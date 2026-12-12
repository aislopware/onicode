import { describe, expect, it } from "vite-plus/test";

import {
  getQuestionAnswerHistory,
  getQuestionAnswerPreview,
  getQuestionAnswerText,
} from "./userInput.js";

// agy's ask_question submits 1-based option values that differ from the labels shown.
const numberedQuestion = {
  id: "q1",
  header: "Question 1",
  question: "What should happen next?",
  options: [
    { label: "Add focused tests", description: "Add focused tests", value: "1" },
    { label: "Refactor the module", description: "Refactor the module", value: "2" },
  ],
};

describe("answers to questions whose option values differ from their labels", () => {
  it("shows the picked option labels, not the submitted values", () => {
    expect(getQuestionAnswerText("1", numberedQuestion)).toBe("Add focused tests");
    expect(getQuestionAnswerText(["1", "2"], numberedQuestion)).toBe(
      "Add focused tests, Refactor the module",
    );
    expect(
      getQuestionAnswerPreview(
        {
          requestId: "request-1",
          answers: { q1: "1" },
          attachmentsByQuestionId: {},
          questionTextById: { q1: "What should happen next?" },
        },
        [numberedQuestion],
      ),
    ).toBe("Add focused tests");
  });

  it("ignores inherited Object prototype keys when presenting answers and attachments", () => {
    const presented = getQuestionAnswerHistory(
      {
        requestId: "request-proto",
        answers: { constructor: "keep going" },
        attachmentsByQuestionId: {},
        questionTextById: { constructor: "Which constructor?" },
      },
      undefined,
    );
    expect(presented.entries).toEqual([
      {
        id: "constructor",
        question: "Which constructor?",
        text: "keep going",
        attachments: [],
      },
    ]);
    expect(presented.preview).toBe("keep going");
  });
});
