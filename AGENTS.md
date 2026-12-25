# LABx

NFT raffles. A seller lists an NFT with a minimum of entrants, packages and maybe an end date. Buyers buy packages in USDC. Chainlink picks the winner, and the NFT is sent to them. LABx takes a percentage. Judge a change by whether it helps a seller list or a buyer enter, and leave out everything else.

- `./dev` starts a whole LABx on this computer, with a raffle of every kind, wallets with play money, and draws that happen by themselves.
- `./check` takes about a minute and covers most changes. `./check all` is everything CI runs, with whole raffles in a real browser. `./check same` shows which pages look different from `main`. Their failures say what to do instead.
- A merge to `main` publishes labx.art (Ethereum, not open yet) and labx-two.vercel.app (Sepolia, for testing) within a minute. The owner decides about merges, about anything on Ethereum, with real money or with keys, and about what cannot be undone.
- This repository is public. Names, keys and plans that it does not contain yet stay out of code, commits and pull requests.
- Tell people that their money or NFT moved, or stayed where it was, only when one answer from the chain shows it. Otherwise say what is not known yet and what they can do.
- A reason stands next to the code it explains.
