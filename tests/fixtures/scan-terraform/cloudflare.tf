resource "cloudflare_r2_bucket" "uploads" {
  name = "acme-uploads"
}

resource "cloudflare_d1_database" "main" {
  name = "acme-main"
}

resource "cloudflare_workers_script" "edge" {
  name = "acme-edge"
}
