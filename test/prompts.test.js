import test from "node:test";
import assert from "node:assert/strict";
import { getPromptTemplate } from "../src/prompts.js";

test("loads opinion prompt from yaml catalog", () => {
  const prompt = getPromptTemplate({ promptsYamlPath: "config/prompts.yaml" }, "opinion_system");
  assert.match(prompt, /issue-refinement assistant/i);
});

test("renders variable placeholders in prompt templates", () => {
  const prompt = getPromptTemplate(
    { promptsYamlPath: "config/prompts.yaml" },
    "split_system",
    { maxSubissues: 7 }
  );
  assert.match(prompt, /2 to 7 sub-issues/);
});
