import "ol/ol.css";
import "cesium/Build/Cesium/Widgets/widgets.css";
import { createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./ui/app.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root.");
createRoot(root).render(createElement(StrictMode, null, createElement(App)));
