// Injectable time source, so trial, lockout, notice and deletion dates can be tested.
export const CLOCK = Symbol("BILLING_CLOCK");

export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}
