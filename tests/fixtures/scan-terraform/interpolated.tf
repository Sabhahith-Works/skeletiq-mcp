resource "aws_sns_topic" "events" {
  name = "${var.prefix}-events"
}

resource "aws_dynamodb_table" "sessions" {
  name = lower(var.table)
}
