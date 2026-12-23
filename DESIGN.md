# LABx design

A raffle site that anyone can use. Judge every screen by whether it helps a seller list or a buyer enter. If a word, a step or a choice does neither, leave it out.

## Words

- Say raffle, package, entries, entrants, end date, refund. Never escrow, snapshot, gas, hash, permit or chain ID.
- Say what happens next and who does it. "Confirm in your wallet", "Sending your purchase", "Your money is back in your wallet."
- State a chance as if every package sells, first. The better number for right now comes second.
- An error says what happened to the person's money or NFT, and what they can do.
- One main button for each state.

## Brand

- The supplied logo (`web/public/brand/labx-logo.png`) and favicon. NFT pictures are shown whole, never cropped.
- Basetica for text and controls. Uppercase Sixtyfour for each page's one heading, whose letters settle into place once. "You won!" also gets it.
- Lime `#b9ff87`, purple `#b37df6`, pink `#ff79c0`, mint `#99e9b4`, ink `#202124`. The cursor trail is `#87ffb1`.
- A light page with a 24 px dot grid and a continuous film grain, which can be paused and stands still for those who prefer less motion.
- The logo sits above the centred menu. The current page is underlined, never boxed. The wallet is at the right.

## Materials

- Buttons are one solid colour with a soft inset highlight and shadow. They press in.
- The five packages are smooth metal with embossed capitals and black circles: Entry purple, Bronze, Silver, Gold, Platinum lime. The order never changes.
- Progress fills purple and turns lime when the minimum is met. A win is a lime panel.
- Panels are light with a thin border. No badges, repeated labels or statistics that nobody asked for.

## Layout and access

- Phones first: 320 px wide without sideways scrolling. A raffle's name, and a result, come before its picture.
- One h1 per page, real labels, visible focus, targets of at least 44 px, everything usable by keyboard. What changes by itself is announced.
- Pages arrive with their content. Nothing important waits for a script or an animation.

`web/app/globals.css` holds all of it. The partner cards keep their own brands' colours in `web/app/discounts/partners.css`.
