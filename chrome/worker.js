import { connect } from "./connect.js";
import { createBrowser } from "./browser.js";
import { createPlatformCredits } from "./platform.js";

const credits = createPlatformCredits(chrome);
connect(createBrowser(chrome, credits.owns), credits);
