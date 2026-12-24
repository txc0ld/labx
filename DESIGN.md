# LABx design

A raffle site that anyone can use. Judge every screen by whether it helps a seller list or a buyer enter. If a word, a step or a choice does neither, leave it out.

## Words

- Say raffle, package, entries, entrants, end date, refund. Never escrow, snapshot, gas, hash, permit or chain ID.
- Say what happens next and who does it. "Confirm in your wallet", "Sending your purchase", "Your money is back in your wallet."
- State a chance as if every package sells, first. The better number for right now comes second.
- An error says what happened to the person's money or NFT, and what they can do.
- One main button for each state.

## The look

LABx looks like a small, well-made device: pale plastic lit from above, type made of dots, and one red light. The owner chose it on 24 December 2026 from a picture of an earbuds app. The drawings are LABx's own.

- **Surfaces** are four greys, a step apart: the page `#efeff1`, a device on it `#e8e7ea`, a sheet on the device `#f1f1f3`, and what stands out `#f8f7fa`. What can be pressed or slid is raised. What holds something is cut in, `#dbdadf`. Plain information only gets a thin edge. Shadows are a little violet and fall downwards.
- **Red `#e5222b` is the one accent.** It marks what matters now: the page you are on, the package you chose, your own line, the lamp on the main button, the ball that won, a warning. It is also the dot of the logo. Green `#36c15b` only says that something is on or has been reached. A problem with a field is told in `#b5121b`.
- **Type.** Doto with round dots for headings, results and amounts. Basetica for everything else, in one weight. Small labels are capitals, spaced wide. The full stop, the colon and the percent sign always come from Basetica, because in dots 66.50 reads as 66+50 and 5% as 5X.
- **Controls.** The main button is a raised part that leaves room to move on its track. How many packages is a slider, like a volume. A slider moves exactly as far as the finger that holds it, and pressing it changes nothing. Tabs, switches and packages lie in a tray, and the chosen one is raised. It stays raised while it is being paid for.
- **Packages** show their rank like a die: one dot for Entry, two for Bronze, three for Silver, four for Gold, five for Platinum. The order never changes.
- **Entrants** are lines, each as tall as the entries they hold. Short grey ones stand for the people who are still needed.

## The machine

`web/components/Machine.tsx` draws LABx's draw machine as an engineer would: the prize in its window, the drum with everyone's balls under glass, the board whose chip asks Chainlink, and the tray that pays out. One ball is red.

It is geometry, not a picture and not a 3D library. `web/lib/drawing` works out every line from solid shapes, hides what lies behind something, and lets the balls roll and push each other. All of it is about 6 KB.

It puts itself together once when a page opens, tips towards the pointer, and opens and closes with the slider below it or a tap on that. Once nothing moves, nothing is drawn. It only appears where it says something:

| Where | What it shows |
| --- | --- |
| First page | What this place is, with the picture of a real raffle's NFT in the window |
| How it works | Its four parts, numbered, beside what each one does |
| After a purchase | It closes over the ball that has just been added |
| While a winner is picked | The balls tumble |
| A finished raffle | At rest, below the winning entry on its own red ball |

The page always says the same in words.

## Layout and access

- Phones first: 320 px wide without sideways scrolling. On a phone the screen is the device. On anything larger, devices lie on a page.
- The first page's machine is as large as the window allows, so that on all but the shortest screens the raffles below it show.
- One h1 per page, real labels, visible focus, targets of at least 44 px, everything usable by keyboard. What changes by itself is announced.
- All text has a contrast of at least 4.5 to 1 with what is behind it, and large type at least 3 to 1.
- Pages arrive with their content and with the machine already drawn. Nothing important waits for a script or an animation.
- For people who prefer less motion the machine does not move by itself, and the winning ball is simply there.
- Every width is given in the size of the text, so large text on a small screen gets the simplest layout. In high-contrast mode, edges do what shadows cannot.
- An NFT's picture is shown whole. Only the machine's small window crops it.

`web/app/globals.css` holds all of it. The icon is the machine reduced to its drum and the red ball. `web/public/social.png`, which goes along with a shared link, is the first page's machine at 1200 by 630.

To see everything at once, `LOOK=<folder> npx vitest run test/site/look` takes a picture of every page in every state at four widths. It needs a build for the test chain, as the browser tests do.
