resource "aws_s3_bucket" "assets" {
  bucket = "acme-assets"
  tags = {
    team = "web"
  }
}

resource "aws_sqs_queue" "jobs" {
  name = "acme-jobs"
}

module "network" {
  source = "./network"
}
