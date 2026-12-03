resource "aws_instance" "web" {
  ami = "ami-0abcdef"
}

resource "google_compute_instance" "worker" {
  name = "worker-vm"
}

resource "azurerm_linux_virtual_machine" "linux" {
  name = "linux-vm"
}

resource "azurerm_windows_virtual_machine" "windows" {
  name = "windows-vm"
}
