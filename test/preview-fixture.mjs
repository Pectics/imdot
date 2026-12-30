import { spawnSync } from "node:child_process";
export const ffmpeg = {
  skip: spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0 && "Requires FFmpeg",
};
export const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFElEQVR4nGNgYPhHIhrVMKoBKwIAF5K+gbFxDfgAAAAASUVORK5CYII=",
  "base64",
);
