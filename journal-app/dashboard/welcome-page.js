/* welcome-page.js: the page script of the PUBLIC welcome wizard (server/pages/welcome.js). Plain ES5. It swaps the shared welcome scene,
   intro page and account page (welcome.js) into the server-rendered shell, builds the same bottom bar as the in-app wizard (dots, Back,
   Next / Continue) and pages client-side. The account page has parts a (the signup form) and b (confirm your email); the server renders
   their bodies in #wz-parts. While part b shows, the page polls /login/?action=pending: the moment the address is confirmed the server has
   signed this browser in and the page moves on to the app, where the same page continues with part c (Connect Claude). */
(function () {
	'use strict';
	var cfg = window.BP_WELCOME || {}, W = window.BPWelcome;
	function $(id) { return document.getElementById(id); }
	if (!W) return;
	var wiz = $('wz');
	var scene = W.scene(cfg.brand), intro = W.intro();
	[['wz-welcome', scene.node], ['wz-intro', intro]].forEach(function (x) { var ph = $(x[0]); x[1].id = x[0]; x[1].style.display = 'none'; ph.parentNode.replaceChild(x[1], ph); });

	// the account page: open signups draw the three parts; closed ones draw one plain line and a Sign in button
	var acct, parts = $('wz-parts'), onB = cfg.part === 'b';
	if (cfg.signupOpen) {
		acct = W.account({ parts: [
			{ key: 'a', title: 'Account', state: onB ? 'done' : 'active', summary: cfg.email, body: $('wz-pa') },
			{ key: 'b', title: 'Confirm your email', state: onB ? 'active' : 'locked', body: $('wz-pb') },
			{ key: 'c', title: cfg.memberChat ? ((cfg.claudePlans || []).indexOf('max') !== -1 ? 'Connect Claude (a Claude Max subscription is required)' : 'Connect Claude') : 'Claude in your terminal', state: 'locked' },
			{ key: 'd', title: cfg.twostepRequired ? 'Two-step sign-in' : 'Two-step sign-in (optional)', state: 'locked' }
		] });
	} else {
		acct = { node: document.createElement('div') }; acct.node.className = 'bp-wiz-page bp-wiz-acct';
		var h = document.createElement('h2'); h.className = 'bp-wiz-h'; h.textContent = 'Create your account'; acct.node.appendChild(h);
		acct.node.appendChild($('wz-closed'));
	}
	parts.parentNode.replaceChild(acct.node, parts);
	acct.node.style.display = 'none';
	var steps = { welcome: scene.node, intro: intro, account: acct.node };
	var order = ['welcome', 'intro', 'account'], cur = 'welcome';

	var bar = W.bar(3), back = bar.back, next = bar.next;
	wiz.appendChild(bar.node);
	// Cancel (owner 2026-11-29): on every page but the landing one, back to the landing page. While this browser waits for an email
	// confirmation the server first forgets that wait (/login/?action=abandon), or the landing page would come back as "Confirm your email".
	var cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'bp-ask-btn'; cancel.textContent = 'Cancel';
	bar.acts.insertBefore(cancel, back);
	cancel.addEventListener('click', function () { if (onB) location.href = '/login/?action=abandon'; else if (cfg.forced) location.href = '/'; else show('welcome'); });
	var corner = $('wz-corner');

	function show(step) {
		cur = step;
		cancel.style.display = step === 'welcome' ? 'none' : '';
		if (corner) corner.style.display = step === 'welcome' ? '' : 'none'; // Sign in lives on the landing page only
		order.forEach(function (k) { steps[k].style.display = k === step ? '' : 'none'; });
		bar.setDot(order.indexOf(step));
		back.style.visibility = step === 'welcome' || (step === 'account' && onB) ? 'hidden' : '';
		next.textContent = step === 'account' ? 'Finish' : 'Next';
		next.disabled = step === 'account'; // unlocks in the app, once Claude is connected
		next.style.display = step === 'account' && !cfg.signupOpen ? 'none' : '';
		scene.stop();
		if (step === 'welcome') scene.start();
		if (step === 'account' && !onB && cfg.step === 'account') { var f = $('wz-s-email'); if (f) { try { f.focus({ preventScroll: true }); } catch (e) {} } }
	}
	function go(d) { var i = order.indexOf(cur) + d; if (i >= 0 && i < order.length) show(order[i]); }
	back.addEventListener('click', function () { go(-1); });
	next.addEventListener('click', function () { if (cur !== 'account') go(1); });
	document.addEventListener('keydown', function (e) {
		if (e.target && /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(e.target.tagName)) return;
		if ((e.key === 'ArrowRight' || e.key === 'Enter') && (cur === 'welcome' || cur === 'intro')) { e.preventDefault(); go(1); }
		else if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
	});

	// part b: ask the server every 3 s (only while the page is visible) whether THIS browser's pending signup was confirmed
	var busy = false, gone = false;
	function poll() {
		if (gone || busy || document.hidden) return;
		busy = true;
		fetch('/login/?action=pending', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
			.then(function (r) { return r.ok ? r.json() : null; })
			.then(function (j) {
				busy = false; if (!j) return;
				if (j.state === 'verified') { gone = true; location.replace('/app/'); } // already signed in by the server: the app continues the same page
				else if (j.state === 'twostep') { gone = true; location.replace('/login/?action=2fa'); } // two-step is on for this account: the code page comes first
				else if (j.state === 'none') { gone = true; location.replace('/login/'); } // the signup ended (expired, or the address was confirmed: in this browser = on to the app; in another one, that one is signed in and this one signs in here)
			})
			.catch(function () { busy = false; });
	}
	if (onB) { setInterval(poll, 3000); document.addEventListener('visibilitychange', poll); poll(); }

	// A pressed form button answers at once (owner 2026-11-29): the page is a plain form post, so until the next page arrives the button
	// itself says it is working, and a second press cannot post twice.
	document.addEventListener('submit', function (e) {
		var b = e.target && e.target.querySelector ? e.target.querySelector('button[type=submit]') : null;
		if (b) setTimeout(function () { b.disabled = true; b.textContent = 'One moment\u2026'; }, 0);
	});

	show(cfg.forced ? cfg.step : 'welcome');
})();
