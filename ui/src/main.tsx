import { render } from "preact";
import { App } from "./app";
import { adoptSessionFromHash } from "./api";
import "./styles.css";

// Before anything renders (and before the router reads location.hash).
adoptSessionFromHash();

render(<App />, document.getElementById("app")!);
