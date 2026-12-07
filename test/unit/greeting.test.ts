import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pickGreeting } from "../../components/Welcome";

const at = (hour: number) => new Date(2026, 0, 1, hour);

describe("pickGreeting", () => {
  it("includes a greeting for the time of day", () => {
    // The time-of-day greeting is the last option, so the top of the random range lands on it.
    assert.equal(pickGreeting(at(8), () => 0.999), "Good morning.");
    assert.equal(pickGreeting(at(14), () => 0.999), "Good afternoon.");
    assert.equal(pickGreeting(at(20), () => 0.999), "Good evening.");
  });
  it("doesn't say good morning in the middle of the night", () => {
    for (let r = 0; r < 1; r += 0.05) assert.doesNotMatch(pickGreeting(at(3), () => r), /^Good (morning|afternoon|evening)/);
  });
  it("always returns one of its greetings", () => {
    for (let r = 0; r < 1; r += 0.01) assert.ok(pickGreeting(at(10), () => r).length > 0);
  });
});
