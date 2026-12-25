# Monthly cost budget with email alerts at 50 / 80 / 100 % of the ceiling, plus a
# forecast alert when the month is on track to exceed it. The first two budgets in an
# account are free. (A CloudWatch billing alarm would also need "Receive Billing
# Alerts" enabled in Billing preferences and lives in us-east-1 only; the budget
# covers the same ground without either.)
resource "aws_budgets_budget" "monthly" {
  name         = "mam-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.budget_monthly_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  dynamic "notification" {
    for_each = [50, 80, 100]
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value
      threshold_type             = "PERCENTAGE"
      notification_type          = "ACTUAL"
      subscriber_email_addresses = [var.alert_email]
    }
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
}

# A DAILY ceiling as well: a workspace that sends terabytes out, or any other runaway, would only move the
# monthly budget after days. This one mails as soon as ONE day costs more than the ceiling (AWS updates cost data a few times a
# day, so "within hours", not minutes). It is the account's second budget: still free.
resource "aws_budgets_budget" "daily" {
  name         = "mam-daily"
  budget_type  = "COST"
  limit_amount = tostring(var.budget_daily_usd)
  limit_unit   = "USD"
  time_unit    = "DAILY"

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }
}
