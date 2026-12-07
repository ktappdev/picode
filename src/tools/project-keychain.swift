import Foundation
import Security

// Secret values travel through private pipes, never in process arguments.
let args = CommandLine.arguments
guard args.count == 4 else { exit(2) }
let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: args[2],
    kSecAttrAccount as String: args[3],
]
var status: OSStatus
switch args[1] {
case "save":
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard !data.isEmpty else { exit(2) }
    let value = [kSecValueData as String: data]
    status = SecItemAdd(query.merging(value) { _, new in new } as CFDictionary, nil)
    if status == errSecDuplicateItem {
        status = SecItemUpdate(query as CFDictionary, value as CFDictionary)
    }
case "read":
    var request = query
    request[kSecReturnData as String] = true
    var result: CFTypeRef?
    status = SecItemCopyMatching(request as CFDictionary, &result)
    if status == errSecSuccess {
        guard let data = result as? Data else { exit(2) }
        FileHandle.standardOutput.write(data)
    }
case "remove":
    status = SecItemDelete(query as CFDictionary)
    if status == errSecItemNotFound { status = errSecSuccess }
default:
    exit(2)
}
exit(status == errSecSuccess ? 0 : status == errSecItemNotFound ? 3 : 2)
