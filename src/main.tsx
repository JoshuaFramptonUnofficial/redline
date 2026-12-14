import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { installNativeChromeGuards } from "./lib/native-chrome";
import "./index.css";

installNativeChromeGuards();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
