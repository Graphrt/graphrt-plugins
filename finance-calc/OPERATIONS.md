# finance-calc operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `finance-calc.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `loan_schedule` | Monthly installment, total interest and the full repayment schedule of a loan (annuity, flat or declining principal); also shows the real yearly cost of a flat-rate loan | **principal**, **annual_rate_percent**, **term_months**, method, include_schedule, decimals |
| `price_margin` | From the cost and one of selling price, margin % or markup %, work out the other two and the profit per unit (margin is on the price, markup is on the cost) | **cost**, price, margin_percent, markup_percent, decimals |
| `break_even` | How many units you must sell to cover fixed costs (or to reach a profit target), and the revenue that needs | **fixed_costs**, **price_per_unit**, **variable_cost_per_unit**, target_profit, decimals |
| `evaluate_investment` | Net present value, internal rate of return and payback time of a list of cash flows, the first being the money put in (negative) | **cash_flows**, discount_rate_percent, decimals |
| `cash_runway` | How many months the cash on hand lasts at the current monthly expenses and revenue, with a healthy, watch or critical rating | **cash**, **monthly_expenses**, monthly_revenue, decimals |
| `compound_growth` | Future value of an amount growing at a fixed rate, or the compound annual growth rate (CAGR) between a start and an end value | **start_value**, end_value, rate_percent, **periods**, decimals |
