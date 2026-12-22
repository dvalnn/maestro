import { changeset, check, extend, fresh } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";

const EDIT =
	"sed -i s/^15$/agent/ a.txt && echo new > new.txt && ln -s a.txt link";

export const since = composition("since", { examples: [{}] }, () => {
	const seed = check(
		fresh(),
		{ run: "sed -i s/^12$/seed/ a.txt" },
		{ label: "seed" },
	).out.lane;
	return changeset(
		check(extend(seed), { run: EDIT }, { label: "edit" }).out.lane,
		{
			since: seed,
		},
	);
});
