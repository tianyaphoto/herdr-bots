// 手机网页上一条工程待批的处理，跑在自己的线程里（serve.mjs 的 inThread 起它）。逻辑还是 handle 那一份。
import { parentPort, workerData } from "node:worker_threads";
import { handle } from "./serve.mjs";

parentPort.postMessage(handle(workerData.req, workerData.cfg));
