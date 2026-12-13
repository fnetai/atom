// What the shell imports beside its code: Bun's bundler gives a picture's address, and puts a
// stylesheet into the shell's one stylesheet.
declare module "*.svg" {
  const address: string;
  export default address;
}
declare module "*.css" {}
