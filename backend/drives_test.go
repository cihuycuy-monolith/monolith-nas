package main

import (
	"encoding/json"
	"testing"
)

func TestDrivesPayload(t *testing.T) {
	var parsed struct{ Blockdevices []*blockDevice }
	err := json.Unmarshal([]byte(`{"blockdevices":[
	 {"name":"sda","path":"/dev/sda","type":"disk","size":500000000000,"model":"Sistem","children":[
	   {"name":"sda1","path":"/dev/sda1","type":"part","size":1048576},
	   {"name":"sda3","path":"/dev/sda3","type":"part","size":2147483648,"fstype":"squashfs","mountpoints":["/"]},
	   {"name":"sda6","path":"/dev/sda6","type":"part","size":400000000000,"fstype":"ext4","label":"MONODATA","mountpoints":["/DATA"]}]},
	 {"name":"sdb","path":"/dev/sdb","type":"disk","size":1000000000000,"model":"Kosong","rota":true},
	 {"name":"sdc","path":"/dev/sdc","type":"disk","size":32000000000,"tran":"usb","children":[
	   {"name":"sdc1","path":"/dev/sdc1","type":"part","size":31000000000,"fstype":"exfat","label":"FLASH"},
	   {"name":"sdc2","path":"/dev/sdc2","type":"part","size":1000000000,"fstype":"swap","mountpoints":["[SWAP]"]}]}
	]}`), &parsed)
	if err != nil {
		t.Fatal(err)
	}
	got := drivesPayload(parsed.Blockdevices, map[string]string{"sda": "sistem"},
		func(string) (int64, int64) { return 1000, 400 })
	items := got["items"].([]obj)
	var labels []string
	for _, item := range items {
		labels = append(labels, item["label"].(string))
	}
	if len(items) != 3 || labels[0] != "Home" || labels[1] != "Kosong" || labels[2] != "FLASH" {
		t.Fatalf("drive: %v", labels)
	}
	if got["formattedTotalBytes"] != int64(1000) || got["formattedUsedBytes"] != int64(600) {
		t.Fatalf("jumlah: %v", got)
	}
	if items[1]["isFormatted"] != false || items[2]["mounted"] != false {
		t.Fatalf("status: %v", items)
	}
}
