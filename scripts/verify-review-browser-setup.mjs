import { assertLocalReviewPair } from "./localReviewPair.mjs";

// A reused port may belong to a different task, even on the same commit.
export default async function verifyPreviewBeforeBrowserTests() {
  await assertLocalReviewPair();
}
