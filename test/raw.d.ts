// Vite's `?raw` imports: a file's text, for tests that check the docs.
declare module "*?raw" {
  const text: string;
  export default text;
}

// Vite's `import.meta.glob`, for tests that read files of the repository.
interface ImportMeta {
  glob<T>(
    pattern: string,
    options: { query: string; import: string; eager: true },
  ): Record<string, T>;
}
