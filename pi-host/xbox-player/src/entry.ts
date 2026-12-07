// Bundle entry for the Play Xbox page: exposes the Greenlight player and gamepad as a global.
import xCloudPlayer from './player'
import Gamepad from './input/gamepad'
;(window as any).XboxPlayerLib = { xCloudPlayer, Gamepad }
