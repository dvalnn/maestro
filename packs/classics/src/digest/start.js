((e) => {
	e.className = "on";
	try {
		const t = localStorage.getItem("digest-theme");
		if (t) e.dataset.theme = t;
	} catch {}
})(document.documentElement);
