/** Wallets with play money, for ./dev. No build has them in it: `./check build` looks for them. */
if (process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_DEV_CHAIN) {
  const url = process.env.NEXT_PUBLIC_DEV_CHAIN;
  void import("./test/dev/wallets").then(({ announceWallets }) => announceWallets(url));
}
