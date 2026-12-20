package mijia.bridge;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import micam.cloud.Device;
import micam.cloud.Home;
import micam.cloud.HomeApiException;
import micam.cloud.MiCloud;
import micam.creds.Credentials;

import java.math.BigInteger;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Project the normal home-scoped discovery before the SDK discards the device MAC. */
final class CameraInventory {
    interface Gateway { JsonNode call(String path, Object payload); }
    private static final ObjectMapper JSON = new ObjectMapper();

    static List<Device> read(MiCloud cloud, Credentials credentials, Home home) {
        Map<String, Map<String, String>> cameras = new LinkedHashMap<>();
        List<Device> devices = list(cloud::call, home, cameras);
        try {
            String scope = hash(credentials.region + ":" + credentials.userId);
            Path directory = Path.of(System.getProperty("user.home"), "device-inventory", scope);
            Files.createDirectories(directory, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
            Path path = directory.resolve(hash(home.ownerId() + ":" + home.id()) + ".json");
            retainOfflineAddresses(path, devices, cameras);
            Path tmp = Files.createTempFile(directory, ".devices-", ".tmp", PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
            try {
                JSON.writeValue(tmp.toFile(), cameras.values());
                Files.move(tmp, path, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } finally { Files.deleteIfExists(tmp); }
        } catch (Exception ignored) { /* A settings cache must not interrupt the camera stream. */ }
        return devices;
    }

    private static void retainOfflineAddresses(Path path, List<Device> devices, Map<String, Map<String, String>> cameras) {
        try {
            if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) || Files.size(path) > 4 * 1024 * 1024) return;
            Set<String> offline = new HashSet<>();
            for (Device device : devices) if (device.isCamera() && !device.online()) offline.add(device.did());
            if (offline.isEmpty()) return;
            JsonNode previous = JSON.readTree(path.toFile());
            if (!previous.isArray()) return;
            for (JsonNode old : previous) {
                String did = old.path("id").asText("");
                if (!offline.contains(did) || !cameras.containsKey(did)) continue;
                Map<String, String> row = new LinkedHashMap<>(cameras.get(did));
                if (row.get("ip").isEmpty()) row.put("ip", validIp(old.path("ip").asText("")));
                if (row.get("mac").isEmpty()) row.put("mac", validMac(old.path("mac").asText("")));
                cameras.put(did, row);
            }
        } catch (Exception ignored) { /* Rebuild an unreadable settings cache from current discovery. */ }
    }

    private static String hash(String value) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
    }

    static List<Device> list(Gateway gateway, Home home, Map<String, Map<String, String>> cameras) {
        return list(gateway, home, cameras, false);
    }

    /** Include the allowlisted network projection for all devices for the unified provider. */
    static List<Device> list(Gateway gateway, Home home, Map<String, Map<String, String>> inventory, boolean allDevices) {
        Map<String, Device> devices = new LinkedHashMap<>();
        Set<String> cursors = new HashSet<>();
        String cursor = "";
        for (int page = 0; page < 100; page++) {
            JsonNode reply;
            try {
                reply = gateway.call("/v2/home/home_device_list", Map.of("home_id", new BigInteger(home.id()),
                        "home_owner", new BigInteger(home.ownerId()), "start_did", cursor, "limit", 200,
                        "get_split_device", true, "support_smart_home", true));
            } catch (HomeApiException e) { throw e; }
            catch (RuntimeException e) { throw new HomeApiException("home_request_failed"); }
            if (reply == null) throw new HomeApiException("invalid_home_response");
            JsonNode code = reply.path("code");
            if (code.asInt(-1) == 3 || Set.of("SERVICETOKEN_EXPIRED", "serviceToken expired").contains(reply.path("message").asText("")))
                throw new HomeApiException("session_expired");
            if (!code.isIntegralNumber() || !code.canConvertToInt()) throw new HomeApiException("invalid_home_response");
            if (code.intValue() != 0) throw new HomeApiException("home_request_rejected", code.intValue());
            JsonNode result = reply.path("result"), rows = result.path("device_info");
            if (!result.isObject()) throw new HomeApiException("invalid_home_response");
            if (!rows.isArray()) throw new HomeApiException("invalid_device_response");
            for (JsonNode item : rows) {
                String did = item.path("did").asText("");
                if (!item.isObject() || !validKey(did)) throw new HomeApiException("invalid_device_response");
                Device device = new Device(did, item.path("name").asText(""), item.path("model").asText(""),
                        item.path("localip").asText(null), item.path("isOnline").asBoolean(false));
                if (devices.putIfAbsent(did, device) == null && (allDevices || device.isCamera() && did.matches("[0-9]{1,30}"))) {
                    inventory.put(did, Map.of("id", did, "name", device.name(), "ip", validIp(item.path("localip").asText("")),
                            "mac", validMac(item.path("mac").asText(""))));
                }
            }
            JsonNode more = result.get("has_more");
            if (more == null || more.isNull()) return List.copyOf(devices.values());
            if (!more.isBoolean() && !(more.isIntegralNumber() && more.canConvertToInt() && (more.asInt() == 0 || more.asInt() == 1)))
                throw new HomeApiException("invalid_device_response");
            if (!more.asBoolean(false)) return List.copyOf(devices.values());
            JsonNode next = result.path("max_did");
            cursor = next.asText("");
            if (!(next.isTextual() || next.isIntegralNumber()) || !validKey(cursor) || !cursors.add(cursor))
                throw new HomeApiException("device_pagination_incomplete");
        }
        throw new HomeApiException("device_pagination_incomplete");
    }

    private static String validIp(String value) {
        if (value.length() > 45) return "";
        if (value.contains(":") && value.matches("[0-9a-fA-F:.]+")) {
            try { InetAddress.getByName(value); return value; } catch (Exception invalid) { return ""; }
        }
        String[] parts = value.split("\\.", -1);
        if (parts.length != 4) return "";
        for (String part : parts) {
            if (!part.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(part) > 255) return "";
        }
        return value;
    }

    private static String validMac(String value) {
        return value.matches("(?i)([a-f0-9]{12}|[a-f0-9]{2}([:-])(?:[a-f0-9]{2}\\2){4}[a-f0-9]{2})") ? value : "";
    }

    private static boolean validKey(String key) {
        return !key.isBlank() && key.length() <= 128 && key.chars().noneMatch(Character::isISOControl);
    }
}
