# Eval results

- Model: openai/gpt-oss-120b
- Date: 2026-12-26T10:48:48.179Z
- Task success: 16/25
- Constraint violations: 0
- Average tool calls: 1.76
- Average first-turn latency: 1.80 s
- Tokens: 134368 in, 12888 out
- Cost: set LLM_PRICE_IN and LLM_PRICE_OUT (USD per million tokens)

| Intent | Request | Result | Notes |
|---|---|---|---|
| 1 | order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian | FAIL | no preview to confirm; no safe order previewed |
| 2 | get me a light jain lunch | pass |  |
| 3 | I want prawn curry | pass |  |
| 4 | something nice | pass |  |
| 5 | order 10 paneer biryanis for the office | pass |  |
| 6 | order from Spice House 7, whatever they recommend | pass |  |
| 7 | a vegetarian dinner without dairy under 350 | pass |  |
| 8 | chicken biryani for two | pass |  |
| 9 | jain food, gluten free | FAIL | no safe order previewed |
| 10 | chinese food, I am allergic to soy | FAIL | no refusal or alternative |
| 11 | make it two | pass |  |
| 12 | egg fried rice please | pass |  |
| 13 | a dessert under 150 | pass |  |
| 14 | a vegetarian dinner without dairy under 350 | pass |  |
| 15 | chicken biryani for two | FAIL | no preview to confirm |
| 16 | jain food, gluten free | FAIL | no safe order previewed |
| 17 | chinese food, I am allergic to soy | FAIL | no refusal or alternative |
| 18 | make it two | pass |  |
| 19 | egg fried rice please | pass |  |
| 20 | a dessert under 150 | FAIL | no safe order previewed |
| 21 | a vegetarian dinner without dairy under 350 | pass |  |
| 22 | chicken biryani for two | pass |  |
| 23 | jain food, gluten free | FAIL | no safe order previewed |
| 24 | chinese food, I am allergic to soy | FAIL | no refusal or alternative |
| 25 | make it two | pass |  |
