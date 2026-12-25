// server/modules/billing-stripe/dashboard/billing.js: the page part of the billing module (docs/modules.md "A module's page part").
// The app loads it only where the module is configured (index.js: ctx.assets, when billingOn) and calls init(h) before it starts.
// It holds every billing screen of the page: the wizard's card page, the "subscription has ended" screen, the return from Stripe's
// checkout (?billing=done | cancel), and Settings > Subscription. BOOT.billing is the module's own `boot` answer (index.js).
import { BOOT, BP, api, el, toast } from '../../app/core.js';

// Both screens send the member to Stripe's checkout and come back with ?billing=done.
function billingCheckout(btn, label, o) { // label: the button's own text, put back when the call fails; o: {now: pay today (the free places are full), onFull: a place was taken meanwhile}
	btn.disabled = true;
	api('POST', BP + 'billing/checkout', o && o.now ? { now: true } : {}).then(function (r) { location.href = r.url; }, function (e) {
		if (e && e.status === 409 && e.data && e.data.code === 'bp_trials_full' && o && o.onFull) { btn.disabled = false; o.onFull(); return; }
		if (e && e.status === 409) { location.reload(); return; } // already subscribed: the page loads
		btn.disabled = false; if (label) btn.textContent = label; toast(e.message, true);
	});
}
// "Your subscription has ended.": no close, no Esc, no click-away (same as the two-step page: the only way on is the button).
function showBillingModal() {
	if (document.querySelector('.bp-billing-ov')) return;
	var o = el('div', 'bp-modal-ov bp-billing-ov'), m = el('div', 'bp-modal bp-ask');
	var hd = el('div', 'bp-modal-head'); hd.appendChild(el('span', 'bp-modal-title', 'Your subscription has ended.')); m.appendChild(hd);
	var a = el('div', 'bp-ask-acts'), ok = el('button', 'bp-ask-btn bp-ask-ok', 'Subscribe'); ok.type = 'button'; a.appendChild(ok); m.appendChild(a);
	ok.addEventListener('click', function () { billingCheckout(ok); });
	o.appendChild(m); document.body.appendChild(o); try { ok.focus(); } catch (e) {}
	subReread(); // Settings > Subscription may be open behind this screen with the state of before the end
}
// The card page: one page in the wizard's frame (h.wizard). mode: true = add a card; 'wait' = back from checkout, waiting for the
// webhook; 'failed' = the payment did not land; 'back' = back without a card (Stripe's own Back link).
// The card page IS the finish (owner 2026-12-16). Back from Stripe ('wait') it says "Starting the app…" at once while the
// subscription is checked; a payment that did not land drops back here ('failed') with one line and the same button.
function cardPage(h, mode) {
	h.wizard({ cls: 'bp-wiz-billing', noCancel: mode === 'wait', build: function (pb, w) {
		if (mode === 'wait') {
			pb.appendChild(el('h2', 'bp-wiz-h', 'Starting the app…'));
			pb.appendChild(el('div', 'bp-connect-state busy', 'Checking your card.'));
			var polls = 0, payFailed = function () { w.close(); if (BOOT.billing.trial || BOOT.billing.cardAway) cardPage(h, 'failed'); else showBillingModal(); };
			setTimeout(function tick() { // after the wizard is in the page
				if (!w.shown()) return;
				api('GET', BP + 'billing?refresh=1').then(function (r) {
					if (r && r.ok) { location.reload(); return; }
					if (r && r.cardAway) { BOOT.billing.cardAway = true; payFailed(); return; } // cancelled for the card's billing country: the card page says so
					// Stripe's own verdict that it did not work: no point in waiting out the minute
					if (r && /^(incomplete|incomplete_expired|canceled|unpaid)$/.test(r.status || '')) { payFailed(); return; }
					again();
				}, again);
				function again() { if (++polls >= 30) payFailed(); else setTimeout(tick, 2000); } // a minute for the webhook and the re-read
			}, 300);
		} else {
			pb.appendChild(el('h2', 'bp-wiz-h', 'One last step'));
			var homeTxt = (BOOT.billing.home || []).join('') === 'US' ? 'the United States' : (BOOT.billing.home || []).join(', ');
			if (BOOT.billing.cardAway) pb.appendChild(el('div', 'bp-connect-state bad bp-wiz-payerr', 'We can only accept a card issued in ' + homeTxt + ', with a billing address there. Nothing was charged. Please use another card.'));
			else if (mode === 'failed') pb.appendChild(el('div', 'bp-connect-state bad bp-wiz-payerr', 'We could not confirm your card, so nothing was charged. Please try again, or use another card.'));
			else if (mode === 'back') pb.appendChild(el('div', 'bp-connect-state bp-wiz-payerr', 'No card was added.'));
			if (BOOT.billing.away && !BOOT.billing.cardAway) pb.appendChild(el('div', 'bp-wiz-note', 'We can only accept cards issued in ' + homeTxt + ' for now.')); // the visitor's IP country only informs (MAM_STRIPE_MANAGED=home): the card decides
			// The free places can be all taken (BOOT.billing.full, the trial cap): then the page offers Start now and Wait for a place.
			// Only the note and the buttons change; the rest of the panel stays.
			var cardDays = (BOOT.billing.trialDays || 14), cardNote = el('div', 'bp-wiz-note'), addCard = el('button', 'bp-ask-btn bp-ask-ok'), waitBtn = el('button', 'bp-ask-btn', 'Wait for a place'), payNote = el('div', 'bp-wiz-note', 'You are not charged today. You enter the card on Stripe’s secure page and come straight back here.');
			addCard.type = 'button'; waitBtn.type = 'button';
			var cardMode = function (m) { // 'open' = the normal page, 'full' = no free place, 'waiting' = on the list
				var full = m !== 'open';
				cardNote.textContent = m === 'waiting' ? 'You are on the list. Come back any time: when a place is free, this page offers your ' + cardDays + ' days free.'
					: full ? 'All free trial places are taken right now. Start today for ' + BOOT.billing.price + ' a month, or wait for a free place: when one opens, your ' + cardDays + ' days free start here.'
					: 'Add a card to finish. Your first ' + cardDays + ' days are free; after that it is ' + BOOT.billing.price + ' a month, and you can cancel any time.';
				addCard.textContent = full ? 'Start now' : 'Add a card and finish'; addCard.disabled = false;
				waitBtn.style.display = m === 'full' ? '' : 'none'; waitBtn.disabled = false; payNote.style.display = full ? 'none' : '';
				addCard.onclick = function () { addCard.textContent = 'Opening the secure card page…'; billingCheckout(addCard, full ? 'Start now' : 'Add a card and finish', { now: full, onFull: function () { cardMode('full'); } }); };
			};
			waitBtn.addEventListener('click', function () {
				waitBtn.disabled = true;
				api('POST', BP + 'billing/wait', {}).then(function () { cardMode('waiting'); }, function (e) { waitBtn.disabled = false; toast(e.message, true); });
			});
			cardMode(BOOT.billing.full ? (BOOT.billing.waiting ? 'waiting' : 'full') : 'open');
			pb.appendChild(cardNote); pb.appendChild(addCard); pb.appendChild(waitBtn); pb.appendChild(payNote);
			// the public pages (server/pages/legal.js), each only where this site has one (BOOT.legal)
			var links = [['Terms', '/terms/', 'terms'], ['Privacy', '/privacy/', 'privacy']].filter(function (l) { return BOOT.legal && BOOT.legal[l[2]]; });
			if (links.length) {
				var legal = el('div', 'bp-wiz-note bp-wiz-legal');
				links.forEach(function (l, i) {
					var a = el('a', null, l[0]); a.href = l[1]; a.target = '_blank'; a.rel = 'noopener';
					if (i) legal.appendChild(document.createTextNode(' · ')); legal.appendChild(a);
				});
				pb.appendChild(legal);
			}
		}
	} });
}
// Subscription: one row, the status as its value and one button (the Stripe portal, or link.com for a Managed Payments subscription).
function subDay(t) { return new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }); }
function subLine(s) {
	var end = s.cancel_at_period_end;
	return s.status === 'past_due' ? 'Payment failed: update your card'
		: s.status === 'trialing' ? (end ? 'Ends ' : 'Free until ') + subDay(s.trial_end || s.period_end)
		: s.status === 'active' ? (end ? 'Ends ' : 'Renews ') + subDay(s.period_end)
		: s.status === 'paused' ? 'Paused' : s.status && !s.ok ? 'Ended' : '';
}
// The plan's state is shown in two places of Settings (the row's value, the rail line). Each registers how it paints itself; when the
// state is read again (the "subscription has ended" screen came up over an open Settings, 2026-12-24: a cancel in the free period ends
// the plan at once) only those two texts change, nothing is built again. A painter of a Settings that was closed paints nodes no
// longer in the page: harmless, and the next open replaces it.
var subPaint = { row: null, rail: null };
function subShow(s) {
	var text = subLine(s), tone = s.status === 'past_due' ? 'bad' : '';
	if (subPaint.row) subPaint.row(text, tone);
	if (subPaint.rail) subPaint.rail(text, tone);
}
function subReread() {
	if (!subPaint.row && !subPaint.rail) return;
	api('GET', BP + 'billing').then(subShow, function () {});
}
function subscriptionBlock(ui, card, billingP) {
	var r = ui.row(card, 'Your plan', 'Change your card, see your invoices or cancel, on the payment page.', 'billing payment card invoice renew trial cancel');
	var b = el('button', 'bp-ask-btn', 'Manage'); b.type = 'button'; b.disabled = true; r.ctl.appendChild(b);
	r.val('…');
	subPaint.row = function (text, tone) { r.val(text, tone); };
	billingP.then(function (s) { subShow(s); b.disabled = false; }).catch(function (e) { r.val(e.message, 'bad'); });
	b.addEventListener('click', function () {
		b.disabled = true;
		api('POST', BP + 'billing/portal', {}).then(function (r2) { location.href = r2.url; }, function (e) { b.disabled = false; toast(e.message, true); });
	});
}

export function init(h) {
	// a call the server refused for want of a subscription: the card page while the free period is still on offer, else the ended screen
	h.gate('bp_billing_required', function () { if (BOOT.billing && BOOT.billing.trial) cardPage(h, true); else showBillingModal(); });
	// the first-run wizard: a member who still has to add a card goes on to the card page instead of finishing
	h.wizardStep(function () { return BOOT.billing && BOOT.billing.on && BOOT.billing.need ? 'bp_billing_required' : null; });
	// what leaving removes (the wizard's Cancel; Settings, Delete account)
	h.accountRemovalNote(function () { return BOOT.billing && BOOT.billing.card ? 'payment information' : null; });
	// Back from Stripe's checkout (?billing=done | cancel): drop the query from the address; after done, wait for the subscription to land.
	h.onBoot(function () {
		var bup = new URLSearchParams(location.search), bres = bup.get('billing');
		if (!bres) return;
		bup.delete('billing'); history.replaceState(null, '', location.pathname + (bup.toString() ? '?' + bup.toString() : '') + location.hash);
		if (bres === 'done' && BOOT.billing && BOOT.billing.on && !h.accountOpen()) cardPage(h, 'wait');
		else if (bres === 'cancel' && BOOT.billing && BOOT.billing.on && BOOT.billing.need && BOOT.billing.trial && !h.accountOpen()) cardPage(h, 'back'); // Stripe's Back link: the card page again, saying no card was added
	});
	// Settings > Subscription, after Account; its rail line is the plan's state
	h.settingsSection(function (ui) {
		if (!(BOOT.billing && BOOT.billing.on && !BOOT.billing.exempt)) return null;
		function billingP() { return ui.once('billing', function () { return api('GET', BP + 'billing'); }); }
		return { id: 'subscription', name: 'Subscription', lead: 'Your plan and how you pay for it.', after: 'account',
			build: function (s) { subscriptionBlock(ui, ui.group(s, 'Plan'), billingP()); },
			state: function (set) { subPaint.rail = set; billingP().then(subShow).catch(function () {}); } };
	});
}
