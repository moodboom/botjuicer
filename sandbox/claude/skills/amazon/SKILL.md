---
name: amazon
description: Turn a shopping list into ONE link that fills the member's Amazon cart, via the helper `mam-amazon`. Use whenever the member gives a shopping list, says "add to my Amazon cart", "order these", "buy these", "get me ...", or wants ingredients, parts, supplies or gifts bought on Amazon. The member checks out themselves; you never log in to Amazon or place an order.
---

# amazon - one link that fills the cart

The result is ONE link. The member clicks it in their own browser, where they are already logged in to Amazon; every item lands in their cart; they
review the cart and check out. That is the whole feature.

## Boundaries (hard)
- NEVER ask for, take or store an Amazon login, password, payment detail or session. NEVER place an order. NEVER automate the Amazon site (no browser
  driving, no scraping a logged-in page). The member does the last step.
- Build the link ONLY with `mam-amazon`. Never use a third-party link generator or shortener: some swap in someone else's affiliate tag.

## Method
1. Turn the list into products: find each item's page and take its ASIN, the 10-character id after `/dp/` in the product URL
   (`https://www.amazon.com/.../dp/B08N5WRWNW/...` -> `B08N5WRWNW`). Note the quantity wanted.
2. `mam-amazon link --title "Pantry spices" B08N5WRWNW:2 B07XJ8C8F5 ...` (always give `--title`: a few words, at most 40 characters, naming what
   the list is for or what is in it; the title becomes the link file's name;
   `ASIN` or `ASIN:quantity`, 1 to 50 items, quantity 1 to 99) prints the link, built with the member's
   marketplace and an Associate tag (see the last section). `mam-amazon --status` shows which. Exit 2 = the tool is not enabled for them (or the sandbox needs
   a restart): say so and stop.
3. Give the member the link, plus a short list of what is in it (name, quantity).
   Print the link as plain text, whole, on a line of its own (no markdown link, no shortening). The member cannot click text in the pane: the link is
   captured into the project's `links/` folder and shown in the file browser, named from your title; that is how they open it. Say so in a few words
   ("open it from the Files tree, links folder"). Product page links you print are captured there too.

## Refining the list (drafts)
The link ADDS to the cart; it never replaces or removes anything. Opening it shows Amazon's confirmation page, and nothing is in the cart until the
member presses the add button there. So a second link on top of one they already added doubles those items. Rules:
- Keep ONE full list (item, pick, ASIN, quantity) as the source of truth and update it with every change the member asks for.
- Until the member says they added a link to their cart, treat every link as a DRAFT: after each change give a fresh link with the WHOLE current
  list. Never a link with only the new or changed items. Say in one line that it is the full list and replaces the earlier links.
- Never assume a link was added. If it is unclear whether the member pressed add on an earlier link, ask once, plainly ("Did you add the earlier
  link to your cart?"), before giving the next one.
- If they DID add an earlier link: do not send the full list again. Send a link with only the items that are new, and list by hand what they must
  change in the cart themselves: items to remove, quantities to change. A link cannot do either. If the changes are many, offer the other way:
  they empty the cart and you send one full link.
- When the list has several candidates for one item, repeat that with each link so the extras are not bought by accident.

## Where the link goes
There are no Amazon buttons. A link you print is captured like every other link into the project's `links/` folder (a `.url` file, shown in the file browser); the member moves, renames or deletes it there.

## Honesty
- Products found by search have prices, stock and ratings that are NOT verified unless you actually checked them: say so.
- When a brand or size matters, ask the member to confirm the pick before building the link; offer alternatives.
- Several candidates for one item may all go in the cart, for the member to choose there; say which they are.
- Tell the member to check the cart (items, quantities, prices) before checking out.

## The Associate tag
A www.amazon.com link may carry an Amazon Associate tag: the service's own when its operator has set one, or the member's own when they
saved one in Settings > Amazon (where their plan allows it). `mam-amazon` adds it, or none; never add, change or remove a tag yourself. If the
member asks: when a link carries the service's tag, the service is an Amazon Associate and earns from qualifying purchases made through
these links, at no cost to them; a link without a tag earns nobody anything.
