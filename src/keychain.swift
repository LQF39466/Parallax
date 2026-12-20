// This helper receives the secret only on stdin and returns it only on stdout.
import Foundation
import Security

guard CommandLine.arguments.count == 3 else { exit(1) }
let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "LLM-Req providers",
    kSecAttrAccount as String: CommandLine.arguments[2]
]
var status: OSStatus
switch CommandLine.arguments[1] {
case "read":
    var item: CFTypeRef?
    var search = query
    search[kSecReturnData as String] = true
    status = SecItemCopyMatching(search as CFDictionary, &item)
    if status == errSecItemNotFound { exit(0) }
    guard status == errSecSuccess, let data = item as? Data else { exit(1) }
    FileHandle.standardOutput.write(data)
case "write":
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard !data.isEmpty else { exit(1) }
    let update = [kSecValueData as String: data]
    status = SecItemUpdate(query as CFDictionary, update as CFDictionary)
    if status == errSecItemNotFound {
        var add = query
        add[kSecValueData as String] = data
        status = SecItemAdd(add as CFDictionary, nil)
    }
case "clear":
    status = SecItemDelete(query as CFDictionary)
    if status == errSecItemNotFound { exit(0) }
default:
    exit(1)
}
exit(status == errSecSuccess ? 0 : 1)
