// The shell's files are taken into Atom when it is built (SH1): a page and a stylesheet as text,
// pictures as files beside the code.
declare module "*.css" {
  const text: string;
  export default text;
}
declare module "*.ico" {
  const path: string;
  export default path;
}
declare module "*.png" {
  const path: string;
  export default path;
}
declare module "*.svg" {
  const path: string;
  export default path;
}
