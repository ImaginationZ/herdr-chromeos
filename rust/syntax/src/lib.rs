//! herdr-app's syntect highlighter (crates/herdr-shell/src/syntax.rs), for
//! the DOM Editor (src/kit/syntax.js) as a WebAssembly module with a C ABI.
//!
//! It parses as `SyntectHighlighter::reparse` does and names each run as
//! `semantic_name` and `markup_name` do; the page keeps the colors
//! (`SyntaxStyles`, in src/kit/syntax.js). Exports:
//!
//! - `alloc(len)` and `dealloc(ptr, len)`: memory for the page's UTF-8 input.
//! - `has_syntax(lang, len)`: 1 when syntect finds a syntax by that token or
//!   extension (`find_syntax`), else 0.
//! - `highlight(lang, lang_len, text, text_len)`: the number of u32 in the
//!   result, which `out()` points at: four per run, (line, start, end, name),
//!   with start and end in UTF-16 code units within the line (a JavaScript
//!   string's indices), the line's ending left out, and name an index into
//!   [`NAMES`]. Runs of one line come in order and do not overlap.

use std::{cell::RefCell, collections::HashMap, sync::LazyLock};

use syntect::{
    parsing::{ParseState, Scope, ScopeStack, SyntaxReference, SyntaxSet},
    util::LinesWithEndings,
};

static SYNTAX_SET: LazyLock<SyntaxSet> = LazyLock::new(SyntaxSet::load_defaults_newlines);

/// The semantic names, by index; src/kit/syntax.js holds the same list.
pub const NAMES: [&str; 19] = [
    "comment",
    "string.escape",
    "string",
    "number",
    "boolean",
    "operator",
    "keyword",
    "function",
    "type",
    "variable",
    "constant",
    "punctuation",
    "heading",
    "strong",
    "emphasis",
    "code",
    "quote",
    "list",
    "link",
];

fn index(name: &str) -> u32 {
    NAMES.iter().position(|n| *n == name).expect("a name in NAMES") as u32
}

fn find_syntax(language: &str) -> Option<&'static SyntaxReference> {
    SYNTAX_SET
        .find_syntax_by_token(language)
        .or_else(|| SYNTAX_SET.find_syntax_by_extension(language))
}

/// syntax.rs's `semantic_name`.
fn semantic_name(scope: Scope, markdown: bool) -> Option<&'static str> {
    let scope = scope.build_string();
    if markdown {
        if let Some(name) = markup_name(&scope) {
            return Some(name);
        }
    }
    let name = if scope.starts_with("comment") {
        "comment"
    } else if scope.starts_with("constant.character.escape") {
        "string.escape"
    } else if scope.starts_with("string") {
        "string"
    } else if scope.starts_with("constant.numeric") {
        "number"
    } else if scope.starts_with("constant.language.boolean") {
        "boolean"
    } else if scope.starts_with("keyword.operator") {
        "operator"
    } else if scope.starts_with("keyword") || scope.starts_with("storage") {
        "keyword"
    } else if scope.starts_with("entity.name.function") || scope.starts_with("support.function") {
        "function"
    } else if scope.starts_with("entity.name.type")
        || scope.starts_with("entity.name.class")
        || scope.starts_with("support.type")
    {
        "type"
    } else if scope.starts_with("variable") {
        "variable"
    } else if scope.starts_with("constant") {
        "constant"
    } else if scope.starts_with("punctuation") {
        "punctuation"
    } else {
        return None;
    };
    Some(name)
}

/// syntax.rs's `markup_name`.
fn markup_name(scope: &str) -> Option<&'static str> {
    const NAMES: &[(&[&str], &str)] = &[
        (&["markup.heading", "punctuation.definition.heading"], "heading"),
        (&["markup.bold", "punctuation.definition.bold"], "strong"),
        (&["markup.italic", "punctuation.definition.italic"], "emphasis"),
        (&["markup.raw", "punctuation.definition.raw"], "code"),
        (&["markup.quote", "punctuation.definition.blockquote"], "quote"),
        (
            &[
                "markup.list.numbered.bullet",
                "markup.list.unnumbered.bullet",
                "punctuation.definition.list_item",
            ],
            "list",
        ),
        (&["markup.underline.link"], "link"),
    ];
    NAMES
        .iter()
        .find(|(prefixes, _)| prefixes.iter().any(|prefix| scope.starts_with(prefix)))
        .map(|(_, name)| *name)
}

/// One run: line, start and end in UTF-16 units, name index.
pub type Run = [u32; 4];

/// Highlights `text` as syntax.rs's `reparse` does; None when no syntax fits.
pub fn highlight(language: &str, text: &str) -> Option<Vec<Run>> {
    let syntax = find_syntax(language)?;
    let markdown = syntax.name == "Markdown";
    let mut names: HashMap<Scope, Option<u32>> = HashMap::new();
    let mut parser = ParseState::new(syntax);
    let mut scopes = ScopeStack::new();
    let mut runs: Vec<Run> = Vec::new();

    for (n, line) in LinesWithEndings::from(text).enumerate() {
        let body = line.trim_end_matches(['\n']).len();
        // UTF-16 index of each byte offset that starts a char, and of the end.
        let mut utf16 = vec![0u32; line.len() + 1];
        let mut at = 0u32;
        for (i, c) in line.char_indices() {
            utf16[i] = at;
            at += c.len_utf16() as u32;
        }
        utf16[line.len()] = at;

        let mut push = |start: usize, end: usize, scopes: &ScopeStack| {
            let end = end.min(body);
            if start >= end {
                return;
            }
            let name = scopes.scopes.iter().rev().find_map(|scope| {
                *names
                    .entry(*scope)
                    .or_insert_with(|| semantic_name(*scope, markdown).map(index))
            });
            let Some(name) = name else { return };
            let (a, b) = (utf16[start], utf16[end]);
            match runs.last_mut() {
                Some(last) if last[0] == n as u32 && last[2] == a && last[3] == name => last[2] = b,
                _ => runs.push([n as u32, a, b, name]),
            }
        };
        if let Ok(operations) = parser.parse_line(line, &SYNTAX_SET) {
            let mut cursor = 0;
            for (i, operation) in operations {
                push(cursor, i, &scopes);
                let _ = scopes.apply(&operation);
                cursor = i;
            }
            push(cursor, line.len(), &scopes);
        }
    }
    Some(runs)
}

thread_local! {
    static OUT: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

/// # Safety
/// The page frees it with `dealloc(ptr, len)`.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `ptr` and `len` are an `alloc` result and its length.
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

unsafe fn str_at<'a>(ptr: *const u8, len: usize) -> &'a str {
    std::str::from_utf8(std::slice::from_raw_parts(ptr, len)).unwrap_or("")
}

/// # Safety
/// `ptr` and `len` are UTF-8 the page wrote into `alloc`'s memory.
#[no_mangle]
pub unsafe extern "C" fn has_syntax(ptr: *const u8, len: usize) -> u32 {
    find_syntax(str_at(ptr, len)).is_some() as u32
}

/// # Safety
/// Both pairs are UTF-8 the page wrote into `alloc`'s memory.
#[no_mangle]
pub unsafe extern "C" fn highlight_utf8(lang: *const u8, lang_len: usize, text: *const u8, text_len: usize) -> usize {
    let runs = highlight(str_at(lang, lang_len), str_at(text, text_len)).unwrap_or_default();
    OUT.with(|out| {
        let mut out = out.borrow_mut();
        out.clear();
        out.extend(runs.iter().flatten());
        out.len()
    })
}

/// Where `highlight_utf8`'s result starts.
#[no_mangle]
pub extern "C" fn out() -> *const u32 {
    OUT.with(|out| out.borrow().as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn named(lang: &str, text: &str) -> Vec<(u32, u32, u32, &'static str)> {
        highlight(lang, text).unwrap().iter().map(|r| (r[0], r[1], r[2], NAMES[r[3] as usize])).collect()
    }

    #[test]
    fn rust_and_unknown() {
        let runs = named("rs", "fn main() { let x = 1; }\n");
        assert!(runs.contains(&(0, 0, 2, "keyword")));
        assert!(runs.contains(&(0, 3, 7, "function")));
        assert!(runs.contains(&(0, 20, 21, "number")));
        assert!(highlight("brainfuck", "+").is_none());
    }

    #[test]
    fn utf16_columns_and_markdown() {
        // "é" is one UTF-16 unit and two UTF-8 bytes; "😀" is two and four.
        let runs = named("py", "x = '😀é' # c\n");
        assert!(runs.contains(&(0, 5, 8, "string")) && runs.contains(&(0, 11, 13, "comment")), "{runs:?}");
        let md = named("md", "# Title\n");
        assert_eq!(md, vec![(0, 0, 7, "heading")]);
    }
}
