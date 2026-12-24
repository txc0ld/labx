export {};

declare global {
  interface Window {
    /** The older way for a browser wallet to be found. */
    ethereum?: { request: (args: { method: string; params?: readonly unknown[] }) => Promise<unknown> };
  }
}
