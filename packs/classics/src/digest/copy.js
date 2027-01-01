(() => {
	const all = (s, e = document) => [...e.querySelectorAll(s)],
		$ = (id) => document.getElementById(id),
		b = $("copy"),
		page = document.documentElement.dataset;
	all(".theme").forEach((t) => {
		t.onclick = () => {
			const root = document.documentElement,
				dark = root.dataset.theme
					? root.dataset.theme === "dark"
					: matchMedia("(prefers-color-scheme:dark)").matches;
			root.dataset.theme = dark ? "light" : "dark";
			try {
				localStorage.setItem("digest-theme", root.dataset.theme);
			} catch {}
		};
	});
	if (!b) return;
	const qs = all(".q"),
		seats = all(".seat"),
		rows = all(".sum li"),
		said = qs.map(() => ({ pick: null, own: "" }));
	const sheets = [...qs, document.querySelector(".sum")],
		END = qs.length,
		opts = qs.map((q) => all(".opt", q)),
		fields = qs.map((q) => q.querySelector("textarea")),
		waits = $("waits"),
		score = document.querySelector(".score");
	const calm = matchMedia("(prefers-reduced-motion:reduce)"),
		given = (i) => !!(said[i].pick || said[i].own.trim()),
		drawn = (pick) => pick?.firstChild.innerHTML, // its label as the page draws it, already escaped
		an = (n) => `${n} answer${n > 1 ? "s" : ""}`;
	const text = () => {
		const done = qs.filter((_, i) => given(i)),
			left = qs.filter((_, i) => !given(i)).map((q) => q.dataset.tag);
		const alone =
			done.length &&
			done[0].dataset.ticket &&
			done.every((q) => q.dataset.ticket === done[0].dataset.ticket);
		const line = (q) => {
			const { pick, own } = said[qs.indexOf(q)];
			return `${q.dataset.nth || "Answer"}: ${[pick?.value, own.trim()].filter(Boolean).join(", ")}${pick?.dataset.effect ? `\n(${pick.value}: ${pick.dataset.effect})` : ""}`;
		};
		return [
			done,
			`${alone && page.mention ? `${page.mention} ` : ""}My answers to the daily digest of ${page.project} for ${page.day}. The questions were open at ${page.asof}; if one was settled since, tell me before you act on my answer.\n\n` +
				done
					.map(
						(q) =>
							`${q.dataset.tag} (${q.dataset.about})\nQuestion: ${q.dataset.q}\n${q.dataset.why ? `Why: ${q.dataset.why}\n` : ""}${line(q)}\n`,
					)
					.join("\n") +
				(left.length ? `\nNot answered yet: ${left.join(", ")}\n` : ""),
			alone,
		];
	};
	const markSeat = (i, tag, pick, words) => {
		const yes = given(i);
		seats[i].classList.toggle("done", yes);
		seats[i].querySelector("b").innerHTML = drawn(pick) || (words ? "“…”" : "");
		seats[i].setAttribute(
			"aria-label",
			tag +
				(yes ? `, answered ${pick?.value || "in your own words"}` : ", open"),
		);
	};
	const markRow = (i, pick, words) => {
		const yes = given(i);
		rows[i].classList.toggle("wait", !yes);
		rows[i].querySelector("b").innerHTML = yes ? drawn(pick) || "" : "Open";
		rows[i].querySelector(".words").textContent = words && `“${words}”`;
	};
	const show = () => {
		let n = 0;
		qs.forEach((q, i) => {
			const { pick, own } = said[i],
				words = own.trim();
			n += given(i);
			markSeat(i, q.dataset.tag, pick, words);
			opts[i].forEach((o) => {
				o.setAttribute("aria-pressed", o === pick);
			});
			q.querySelector(".next").hidden = !words;
			markRow(i, pick, words);
		});
		seats[END].querySelector("b").textContent = `${n} of ${END}`;
		seats[END].setAttribute(
			"aria-label",
			`Your answers, ${n} of ${END}, to copy`,
		);
		b.disabled = !n;
		b.textContent = n ? `Copy ${an(n)}` : "No answers yet";
		$("said").textContent = !n
			? ""
			: n < END
				? `${END - n} still open`
				: "All answered";
		$("out").hidden = true;
	};
	// One sheet lies open; the others wait under it, so the page keeps its height and the string its place.
	let now = 0,
		moves = [],
		timer,
		shut = 0,
		fromEnd = false;
	// While one writes, the field grows upward into the free room, or to three lines where there is none; at rest it is one line.
	const size = (f) => {
		f.style.height = "";
		if (document.activeElement !== f) {
			f.scrollTop = 0;
			return;
		}
		const li = f.parentElement,
			last = li.previousElementSibling,
			room = last
				? f.getBoundingClientRect().bottom -
					last.getBoundingClientRect().bottom -
					8
				: 192;
		f.style.height = `${Math.min(Math.max(92, Math.min(192, room)), Math.max(f.offsetHeight, f.scrollHeight + 3))}px`;
	};
	const lay = () => {
		sheets.forEach((q, i) => {
			q.classList.toggle("open", i === now);
			q.inert = i !== now;
		});
		seats.forEach((t, i) => {
			if (i === now) t.setAttribute("aria-current", "true");
			else t.removeAttribute("aria-current");
		});
	};
	const stepTo = (to) => {
		if (calm.matches) return 0;
		return to > now ? 16 : -16;
	};
	// The ground stays where it is; the words leave a little one way and the next ones come in from the other.
	const turn = (to) => {
		clearTimeout(timer);
		if (to < 0 || to > END || to === now) return;
		const old = sheets[now],
			{ opacity, transform } = getComputedStyle(old),
			x = new DOMMatrix(transform).m41,
			step = stepTo(to);
		for (const m of moves) m.cancel();
		old.style.transform = "";
		fromEnd = now === END;
		now = to;
		lay();
		sheets[to].focus({ preventScroll: true });
		if (score.getBoundingClientRect().top < 0)
			score.scrollIntoView({ block: "start" }); // read past its top: the next one starts at its title
		moves = [
			old.animate(
				[
					{ visibility: "visible", opacity, transform },
					{
						visibility: "visible",
						opacity: 0,
						transform: `translateX(${x - step}px)`,
					},
				],
				{ duration: 90, easing: "ease-in" },
			),
			sheets[to].animate(
				[
					{ opacity: 0, transform: `translateX(${step}px)` },
					{ opacity: 1, transform: "none" },
				],
				{
					duration: 240,
					delay: 70,
					fill: "backwards",
					easing: "cubic-bezier(.2,0,0,1)",
				},
			),
		];
	};
	// After an answer: the next open question, or all answers once none is open; an answer changed from there goes back there.
	const on = () => {
		if (fromEnd) return turn(END);
		for (let k = 1; k < END; k++)
			if (!given((now + k) % END)) return turn((now + k) % END);
		turn(END);
	};
	const pick = (o) => {
		if (performance.now() < shut) return; // a second tap of the same press must not answer the next question, nor take this one back
		const it = said[now],
			back = it.pick === o;
		it.pick = back ? null : o;
		show();
		if (back || it.own.trim()) return; // with own words there, Next moves on
		shut = performance.now() + 750;
		timer = setTimeout(on, 480); // long enough to see what was picked
	};
	seats.forEach((t, i) => {
		t.onclick = () => turn(i);
	});
	rows.forEach((r, i) => {
		r.firstChild.onclick = () => turn(i);
	});
	qs.forEach((q, i) => {
		const f = fields[i];
		opts[i].forEach((o) => {
			o.onclick = () => pick(o);
		});
		f.oninput = () => {
			said[i].own = f.value;
			show();
			size(f);
		};
		f.onfocus = () => {
			clearTimeout(timer); // words after a pick: stay
			size(f);
		};
		f.onblur = () => size(f);
		q.querySelector(".next").onclick = on;
	});
	const writing = (e) => {
		if (e.key === "Escape") qs[now].focus({ preventScroll: true });
		else if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && given(now)) on();
	};
	// Says whether the letter did something on the open question.
	const answer = (letter) => {
		if (now === END || letter.length > 1) return false;
		if (letter === "w") {
			fields[now].focus();
			return true;
		}
		const k = opts[now].filter(
			(k) => k.firstChild.textContent[0].toLowerCase() === letter,
		);
		if (k.length !== 1) return false;
		pick(k[0]);
		return true;
	};
	const notOurs = (e) =>
		e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.target.id === "out";
	waits.addEventListener("keydown", (e) => {
		if (e.target === fields[now]) return writing(e);
		if (notOurs(e)) return;
		const way = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
		if (way) turn(now + way);
		else if (!answer(e.key.toLowerCase())) return;
		e.preventDefault();
	});
	// A swipe draws the words along with the finger; let go too soon and they go back.
	let from, across;
	const by = (e) => [
		e.changedTouches[0].clientX - from.clientX,
		e.changedTouches[0].clientY - from.clientY,
	];
	const back = () => {
		const q = sheets[now],
			{ transform } = q.style;
		from = null;
		q.style.transform = "";
		if (transform && !calm.matches)
			q.animate([{ transform }, { transform: "none" }], {
				duration: 200,
				easing: "cubic-bezier(.2,0,0,1)",
			});
	};
	score.addEventListener(
		"touchstart",
		(e) => {
			back();
			across = false;
			if (e.touches.length === 1 && e.target.tagName !== "TEXTAREA")
				from = e.touches[0];
		},
		{ passive: true },
	);
	score.addEventListener(
		"touchmove",
		(e) => {
			if (!from) return;
			const [x, y] = by(e);
			if (!across && Math.hypot(x, y) < 10) return;
			if (!across && Math.abs(x) < 2 * Math.abs(y)) {
				from = null;
				return;
			}
			across = true;
			sheets[now].style.transform = `translateX(${x * 0.3}px)`;
		},
		{ passive: true },
	);
	score.addEventListener(
		"touchend",
		(e) => {
			const x = from && across ? by(e)[0] : 0;
			if (Math.abs(x) > 50) turn(now + (x < 0 ? 1 : -1));
			back();
		},
		{ passive: true },
	);
	score.addEventListener("touchcancel", back, { passive: true });
	show();
	lay();
	// Shows the text selected, to copy by hand, unless the old copy command still works.
	const fallBack = (t) => {
		const o = $("out");
		let ok = false;
		o.hidden = false;
		o.value = t;
		o.focus();
		o.select();
		try {
			ok = document.execCommand("copy");
		} catch {}
		if (ok) {
			o.hidden = true;
			b.focus();
		}
		return ok;
	};
	const copy = async (t) => {
		try {
			await navigator.clipboard.writeText(t);
			return true;
		} catch {
			return fallBack(t);
		}
	};
	const outcome = (ok, alone, count) => {
		if (!ok) return "Copy the text below.";
		if (alone) return "Copied. Paste it on the ticket or in an agent’s thread.";
		return `Copied. Paste ${count > 1 ? "them" : "it"} in an agent’s thread.`;
	};
	b.onclick = async () => {
		const [done, t, alone] = text(),
			ok = await copy(t);
		if (ok) b.textContent = "Copied";
		$("said").textContent = outcome(ok, alone, done.length);
	};
})();
