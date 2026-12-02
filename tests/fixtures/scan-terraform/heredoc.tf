resource "aws_lambda_function" "worker" {
  function_name = "worker"
  name          = "acme-worker"
  policy        = <<EOT
{
  "Statement": [{ "Effect": "Allow"
}
EOT
}

resource "aws_db_instance" "main" {
  name = "acme-orders"
}
