/// <reference lib="webworker" />

import { observeDisplayWork, type LoadingEvent } from "./loading-state.ts";

const scope = self as DedicatedWorkerGlobalScope;
const receive = observeDisplayWork(status => scope.postMessage(status));
scope.addEventListener("message", ({ data }: MessageEvent<LoadingEvent>) => receive(data));
