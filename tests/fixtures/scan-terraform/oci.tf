resource "oci_objectstorage_bucket" "backups" {
  name      = "acme-backups"
  namespace = "acme"
}

resource "oci_core_instance" "app" {
  display_name = "app-server"
}

resource "oci_streaming_stream" "events" {
  name = "acme-events"
}
