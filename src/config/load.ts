import type {BridgeConfig} from '../types.js';
import {bridgeHome} from '../shared/local-paths.js';
import {runtimeConfiguration} from './configuration.js';
export function loadConfig(home = bridgeHome()): BridgeConfig {
  return runtimeConfiguration(home).config;
}
