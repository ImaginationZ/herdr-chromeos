// Text files the build imports as strings (`with { type: "text" }`): CHANGELOG.md (herdr.ts).
declare module "*.md" {
  const text: string;
  export default text;
}
