// @ts-nocheck
import { Strategy } from '../../src';

export default class CustomStrategy extends Strategy {
  constructor() {
    super('custom');
  }

  isEnabled() {
    return true;
  }
}
