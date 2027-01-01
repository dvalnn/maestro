// The tick performs the digest from its tree of `main` through this file, since the name `classics.digest` finds the
// installed pack alone.
export { digest } from "@maestro/classics";
// ADR 0008: a code node's function must be exported by its composition file.
export * from "@maestro/classics/code";
