// What the shell imports beside its code: Bun's bundler gives a picture's address, bundles a
// statically imported stylesheet into the shell's entry stylesheet, and emits a stylesheet
// imported `with { type: "file" }` as its own content-hashed CSS asset (SH4).
declare module "*.svg" {
  const address: string;
  export default address;
}
declare module "*.css" {
  const address: string;
  export default address;
}
