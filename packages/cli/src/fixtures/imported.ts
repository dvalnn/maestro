import { code, composition, Text } from "@maestro/sdk";
import { exclaim } from "./demo/helpers";

export const imported = composition("imported", { examples: [{}] }, () =>
	code(exclaim, { in: { text: "hello" }, out: { text: Text() } }),
);
