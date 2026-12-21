import { connect } from "./connect.js";
import { createBrowser } from "./browser.js";

connect(createBrowser(chrome));
