import { expect, test } from "vitest";
import { classifyGapTopic } from "../packages/domain/src/knowledge/gaps.js";

// Missing multilingual vocabulary or returning text instead of an enum breaks these cases.
test.each([
  ["When will my shipping order arrive?", "shipping"],
  ["Сколько стоит доставка заказа?", "shipping"],
  ["How do I return this item for a refund?", "returns"],
  ["Хочу оформить возврат товара", "returns"],
  ["My invoice payment was charged twice", "billing"],
  ["Вопрос об оплате и счёте", "billing"],
  ["How do I reset my account password?", "account"],
  ["Не могу войти в аккаунт", "account"],
  ["What are your support hours?", "support_hours"],
  ["Какой график работы поддержки?", "support_hours"],
  ["What is your data privacy and security policy?", "security"],
  ["Как вы обеспечиваете безопасность данных?", "security"],
  ["I want a purple bicycle", "other"],
  ["Хочу фиолетовый велосипед", "other"],
  ["", "other"],
])("classifies %s as a fixed topic", (question, topic) => {
  expect(classifyGapTopic(question)).toBe(topic);
});

test("PII and arbitrary labels never become the returned topic", () => {
  expect(
    classifyGapTopic(
      "Shipping for Alice SecretCanary alice@example.test +1 202 555 0113, order a709e6ea-1403-4c9f-ab64-54fe13ea1d55",
    ),
  ).toBe("shipping");
  expect(
    classifyGapTopic("Alice SecretCanary alice@example.test +1 202 555 0113"),
  ).toBe("other");
  expect(classifyGapTopic('{"topic":"SecretCanary","count":999}')).toBe(
    "other",
  );
});

test("keyword substrings inside unrelated words do not create false topics", () => {
  expect(classifyGapTopic("The friendship aboard the spaceship is great")).toBe(
    "other",
  );
});

test("a question with multiple themes has one deterministic category", () => {
  expect(
    classifyGapTopic("Shipping return invoice account security support hours"),
  ).toBe("security");
});
