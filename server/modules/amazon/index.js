// amazon: cart links (Settings > Amazon, the sandbox's mam-amazon, the chat tool amazon_cart_link). Inert for a member until the
// `amazon` tool is on for them. amazon.js = the link and the member's config, routes.js = the page's and the workspace helper's routes.
import { cartLink, linkConfig, toolOn } from './amazon.js';
import { amazonRoutes, amazonSandboxRoutes } from './routes.js';

// The chat tool amazon_cart_link (chat/tools.js asks the `chatTool` hook): the text the chat gets, nothing while the tool is off
// for the member (core then says "not enabled"). A bad list throws the ApiError of cartLink; core turns it into the tool's 422.
function chatTool(name, uid, a = {}) {
  if (name !== 'amazon_cart_link' || !toolOn(uid)) return undefined;
  const link = cartLink(linkConfig(uid), a.items, a.title);
  return `${link}\n\nOne link: opened in the member's own browser, while logged in to Amazon, it adds every item to their cart. Give the link whole, as plain text. Tell them to check the cart (items, quantities, prices) before they check out. This link adds to whatever is already in the cart: if the list changes before they have added it, send a new link with the full list; if they already added an earlier link, link only the new items and name what to remove by hand.`;;
}

export function setup(ctx) {
  ctx.hooks.on('boot', (user) => ({ amazon: toolOn(user.id) })); // Settings shows the Amazon button
  ctx.hooks.on('chatTool', chatTool);
}

export default async function register(app, ctx) {
  await app.register(amazonRoutes); // the page's own routes, inside the api gate
  ctx.routes.open('/api/bp/v1/amazon', amazonSandboxRoutes); // public, bearer-auth per member (mam-amazon in the sandbox)
}
