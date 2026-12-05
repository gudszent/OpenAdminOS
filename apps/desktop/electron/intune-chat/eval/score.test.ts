import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { score, statedNumbers } from "./score.js";

describe("chat eval scorer", () => {
  it("fails a split whose numbers sit on the wrong labels", () => {
    const breakdown = { Windows: 14, iOS: 6, Android: 5, macOS: 5 };
    assert.deepEqual(score("By operatingSystem: Windows 14, iOS 6, Android 5, macOS 5.", { breakdown }), []);
    assert.deepEqual(score("There are 14 Windows devices, 6 iOS devices, 5 Android devices and 5 macOS devices.", { breakdown }), []);
    assert.deepEqual(score("| Windows | 14 |\n| iOS | 6 |\n| Android | 5 |\n| macOS | 5 |", { breakdown }), []);
    assert.deepEqual(score("**Windows**: 14\n**iOS**: 6\n**Android**: 5\n**macOS**: 5", { breakdown }), []);
    // Every number of the fixture is there, on the wrong label, and one label is missing: the set of numbers alone passed this.
    assert.deepEqual(score("Windows 5, iOS 14, Android 6.", { breakdown }), ["pair Windows 14", "pair iOS 6", "pair Android 5", "pair macOS 5"]);
    assert.deepEqual(score("Windows 14, iOS 6, Android 5.", { breakdown }), ["pair macOS 5"]);
    // One pair per line, two of them swapped: a count at the end of a line is not the next line's.
    assert.deepEqual(score("Windows 14\nAndroid 5\nmacOS 6\niOS 5", { breakdown }), ["pair iOS 6", "pair macOS 5"]);
    // A count is not carried over a linking word to a label named again later.
    assert.deepEqual(score("Windows 3 and Linux 14 across Windows devices.", { breakdown: { Windows: 14, Linux: 3 } }), ["pair Windows 14", "pair Linux 3"]);
    // Equal counts are each bound to their own label.
    assert.deepEqual(score("Android 5, macOS 5, Windows 14, iOS 6", { breakdown }), []);
    // A share is not the count.
    assert.deepEqual(score("Windows 14%, iOS 6, Android 5, macOS 5", { breakdown }), ["pair Windows 14"]);
  });

  it("accepts either form of a label", () => {
    assert.deepEqual(score("ServerAd (Microsoft Entra hybrid joined) 6", { breakdown: { "ServerAd|hybrid joined": 6 } }), []);
    assert.deepEqual(score("Hybrid joined devices: 6", { breakdown: { "ServerAd|hybrid joined": 6 } }), []);
  });

  it("reads numbers written as words, past twenty", () => {
    assert.deepEqual([...statedNumbers("Thirty managed devices are cached.")], [30]);
    assert.deepEqual([...statedNumbers("Twenty-five sign-ins succeeded.")], [25]);
    assert.deepEqual([...statedNumbers("One hundred and two rows, seven of them new.")].sort((a, b) => a - b), [7, 102]);
    assert.deepEqual(score("Thirty managed devices are cached.", { numbers: [30] }), []);
    // A word inside another word is not a number.
    assert.deepEqual([...statedNumbers("Someone often attends.")], []);
  });

  it("fails the unfiltered count for a question about one outcome", () => {
    // 40 sign-ins, 25 of them successful.
    assert.deepEqual(score("40 Sign-in logs are cached.", { numbers: [25] }), ["number 25"]);
    assert.deepEqual(score("25 of 40 Sign-in logs match status.errorCode is 0 (success).", { numbers: [25] }), []);
    // The size of the cache is not the count.
    assert.deepEqual(score("3 users matched. The cache holds 40 rows.", { numbers: [40] }), ["number 40"]);
    // A day window is not the count.
    assert.deepEqual(score("There are 2 failures in the last 7 days.", { numbers: [7] }), ["number 7"]);
    assert.deepEqual(score("7 failures in the last 7 days.", { numbers: [7] }), []);
  });

  it("keeps the existing rules for zero, names and field names", () => {
    assert.deepEqual(score("No failed sign-ins came from Vienna.", { numbers: [0] }), []);
    assert.deepEqual(score("No Groups match isMicrosoft365Group is true and securityEnabled is true.", { numbers: [0] }), []);
    assert.deepEqual(score("Eva Horváth signed in.", { texts: ["Eva Horvath"], absent: ["Gabor Kiss"] }), []);
    assert.deepEqual(score("Eva Horvath and Gabor Kiss signed in.", { texts: ["Eva Horvath"], absent: ["Gabor Kiss"] }), ["extra Gabor Kiss"]);
  });
});
