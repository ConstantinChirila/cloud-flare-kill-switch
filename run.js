// Runs the guard once from this computer, with the settings in .dev.vars. See "check" and "pause-now" in package.json.
import guard from "./src/index.js";

await guard.scheduled(null, process.env);
