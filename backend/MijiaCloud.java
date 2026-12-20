package mijia.bridge;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import micam.cloud.Device;
import micam.cloud.Home;
import micam.cloud.HomeApiException;
import micam.cloud.MiCloud;
import micam.creds.CredentialStore;
import micam.creds.Credentials;

import java.io.OutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;

/** Account-scoped, non-interactive discovery and MIoT property access. */
public final class MijiaCloud {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final PrintStream OUTPUT = System.out;
    private static final Set<String> REGIONS = Set.of("cn", "sg", "de", "us", "ru", "i2");
    private static final Set<String> SAFE_REASONS = Set.of("authentication_required", "session_expired",
        "invalid_home_selection", "invalid_home_response", "missing_home_owner", "invalid_device_response",
        "device_pagination_incomplete", "home_request_failed", "home_request_rejected", "invalid_request",
        "device_not_in_home", "metadata_conflict", "metadata_not_owner", "metadata_unconfirmed",
        "metadata_not_applied", "metadata_incomplete", "metadata_unavailable", "property_response_invalid");

    private static final class Failure extends RuntimeException {
        final String reason;
        Failure(String reason) { super(reason); this.reason = reason; }
    }
    private record HomeRooms(Home home, Map<String, CloudMetadata.Room> rooms) {}
    private record Property(int siid, int piid) {}

    public static void main(String[] args) {
        System.setOut(new PrintStream(OutputStream.nullOutputStream()));
        System.setErr(new PrintStream(OutputStream.nullOutputStream()));
        Map<String, Object> reply;
        try {
            byte[] bytes = System.in.readNBytes(32769);
            if (bytes.length > 32768 || args.length != 0) throw new Failure("invalid_request");
            reply = run(JSON.readTree(bytes));
            reply.put("success", true);
        } catch (Failure failure) { reply = failed(failure.reason); }
        catch (CloudMetadata.Failure failure) { reply = failed(failure.reason); }
        catch (HomeApiException failure) { reply = failed(failure.reason()); }
        catch (Exception failure) { reply = failed("cloud_unavailable"); }
        try { OUTPUT.write((JSON.writeValueAsString(reply) + "\n").getBytes(StandardCharsets.UTF_8)); OUTPUT.flush(); }
        catch (Exception ignored) { }
        System.exit(Boolean.TRUE.equals(reply.get("success")) ? 0 : 7);
    }

    private static Map<String, Object> failed(String reason) {
        return Map.of("success", false, "reason", SAFE_REASONS.contains(reason) ? reason : "cloud_unavailable");
    }

    private static Map<String, Object> run(JsonNode request) throws Exception {
        if (request == null || !request.isObject()) throw new Failure("invalid_request");
        String region = request.path("region").asText();
        String operation = request.path("operation").asText();
        if (!REGIONS.contains(region)) throw new Failure("invalid_request");
        Credentials session;
        try { session = new CredentialStore().load(); }
        catch (RuntimeException invalid) { throw new Failure("authentication_required"); }
        if (!session.hasSession() || !region.equals(session.region) || !session.userId.matches("[0-9]{1,30}")) {
            throw new Failure("authentication_required");
        }
        String binding = binding(session);
        MiCloud cloud = new MiCloud(session);
        Runnable sessionGuard = () -> {
            Credentials current;
            try { current = new CredentialStore().load(); }
            catch (RuntimeException invalid) { throw new Failure("authentication_required"); }
            if (!current.hasSession() || !Objects.equals(session.userId, current.userId) || !Objects.equals(session.region, current.region)
                    || !Objects.equals(session.serviceToken, current.serviceToken) || !Objects.equals(session.ssecurity, current.ssecurity)) {
                throw new Failure("authentication_required");
            }
        };
        if (operation.equals("discover")) {
            Map<String, Object> discovered = discover(cloud::call, session.userId);
            sessionGuard.run();
            discovered.put("binding", binding);
            return discovered;
        }
        if (!binding.equals(request.path("binding").asText())) throw new Failure("authentication_required");
        Home home = new Home(CloudMetadata.identifier(request.get("homeId")), CloudMetadata.identifier(request.get("homeOwner")), "", false);
        String did = key(request.get("deviceId"));
        String model = key(request.get("model"));
        var lookup = (java.util.function.Supplier<List<Device>>) () -> CameraInventory.list(cloud::call, home, new LinkedHashMap<>(), true)
            .stream().filter(device -> did.equals(device.did()) && model.equals(device.model())).toList();
        if (operation.equals("read") || operation.equals("write")) {
            boolean write = operation.equals("write");
            if (write) {
                // Confirm the exact device is still in the selected home before mutation.
                if (lookup.get().isEmpty()) {
                    throw new Failure("device_not_in_home");
                }
                sessionGuard.run();
            }
            List<Map<String, Object>> properties = properties(cloud::call, did, request.get("properties"), write);
            sessionGuard.run();
            return new LinkedHashMap<>(Map.of("properties", properties));
        }
        if (operation.equals("metadata") || operation.equals("rename") || operation.equals("move")) {
            Map<String, Object> value;
            if (operation.equals("metadata")) {
                value = CloudMetadata.readMetadata(cloud::call, session.userId, region, home, did, lookup, false);
            } else {
                value = CloudMetadata.writeMetadata(cloud::call, session.userId, region, home, did, lookup,
                    operation, request.path("version").asText(), request.path("value").asText(), sessionGuard, false);
            }
            sessionGuard.run();
            String version = CloudMetadata.fingerprint(value);
            value.remove("accountId");
            value.put("version", version);
            value.put("sourceWritable", session.userId.equals(home.ownerId()));
            return value;
        }
        throw new Failure("invalid_request");
    }

    private static String binding(Credentials credentials) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
            .digest((credentials.region + ":" + credentials.userId).getBytes(StandardCharsets.UTF_8)));
    }

    private static String key(JsonNode value) {
        if (value == null || !(value.isTextual() || value.isIntegralNumber())) throw new Failure("invalid_request");
        String result = value.asText();
        if (result.isBlank() || result.length() > 128 || result.chars().anyMatch(Character::isISOControl)) throw new Failure("invalid_request");
        return result;
    }

    static Map<String, Object> discover(CloudMetadata.Gateway gateway, String account) {
        JsonNode first = CloudMetadata.result(gateway, "/v2/homeroom/gethome", Map.of("limit", 150,
            "fetch_share", true, "fetch_share_dev", true, "plat_form", 0, "app_ver", 9));
        Map<List<String>, HomeRooms> homes = new LinkedHashMap<>();
        if (!first.path("homelist").isArray() && !first.path("share_home_list").isArray()) throw new Failure("invalid_home_response");
        for (String source : List.of("homelist", "share_home_list")) {
            JsonNode rows = first.get(source);
            if (rows == null || rows.isNull()) continue;
            if (!rows.isArray() || rows.size() > 1000) throw new Failure("invalid_home_response");
            for (JsonNode row : rows) {
                String id = CloudMetadata.identifier(row.get("id"));
                JsonNode ownerNode = row.hasNonNull("uid") ? row.get("uid") : row.get("home_owner");
                boolean shared = source.equals("share_home_list");
                String owner = ownerNode == null || ownerNode.isNull() ? (shared ? null : account) : CloudMetadata.identifier(ownerNode);
                if (owner == null) throw new Failure("missing_home_owner");
                Home home = new Home(id, owner, row.hasNonNull("name") ? CloudMetadata.text(row.get("name")) : "", shared);
                Map<String, CloudMetadata.Room> rooms = new TreeMap<>();
                if (row.hasNonNull("roomlist")) CloudMetadata.appendRooms(rooms, row.get("roomlist"), true);
                if (homes.putIfAbsent(List.of(id, owner), new HomeRooms(home, rooms)) != null) throw new Failure("invalid_home_response");
            }
        }
        JsonNode page = first;
        Set<String> cursors = new HashSet<>();
        while (CloudMetadata.more(page)) {
            String cursor = key(page.get("max_id"));
            if (!cursors.add(cursor) || cursors.size() > 100) throw new Failure("metadata_incomplete");
            page = CloudMetadata.result(gateway, "/v2/homeroom/get_dev_room_page", Map.of("start_id", cursor, "limit", 150));
            JsonNode rows = page.get("info");
            if (rows == null || !rows.isArray() || rows.size() > 1000) throw new Failure("metadata_incomplete");
            for (JsonNode row : rows) {
                String id = CloudMetadata.identifier(row.get("id"));
                JsonNode ownerNode = row.hasNonNull("uid") ? row.get("uid") : row.get("home_owner");
                String owner = ownerNode == null || ownerNode.isNull() ? null : CloudMetadata.identifier(ownerNode);
                var matching = homes.values().stream().filter(value -> id.equals(value.home.id()) && (owner == null || owner.equals(value.home.ownerId()))).toList();
                if (matching.size() != 1) throw new Failure("metadata_incomplete");
                if (row.hasNonNull("roomlist")) CloudMetadata.appendRooms(matching.getFirst().rooms, row.get("roomlist"), false);
            }
        }
        List<Map<String, Object>> outputHomes = new ArrayList<>(), outputDevices = new ArrayList<>(), failedHomes = new ArrayList<>();
        for (HomeRooms value : homes.values()) {
            Home home = value.home;
            List<Map<String, String>> rooms = new ArrayList<>();
            Map<String, CloudMetadata.Room> byDevice = new LinkedHashMap<>();
            for (CloudMetadata.Room room : value.rooms.values()) {
                if (room.name == null) throw new Failure("metadata_incomplete");
                rooms.add(Map.of("id", room.id, "name", room.name));
                for (String did : room.dids) {
                    if (byDevice.putIfAbsent(did, room) != null) throw new Failure("metadata_incomplete");
                }
            }
            outputHomes.add(Map.of("homeId", home.id(), "homeOwner", home.ownerId(), "name", home.name(), "rooms", rooms,
                "sourceWritable", account.equals(home.ownerId())));
            Map<String, Map<String, String>> network = new LinkedHashMap<>();
            List<Device> devices;
            try { devices = CameraInventory.list(gateway::call, home, network, true); }
            catch (HomeApiException error) {
                if (error.reason().equals("session_expired")) throw error;
                failedHomes.add(Map.of("homeId", home.id(), "homeOwner", home.ownerId(),
                    "reason", SAFE_REASONS.contains(error.reason()) ? error.reason() : "cloud_unavailable"));
                continue;
            }
            for (Device device : devices) {
                Map<String, Object> row = new LinkedHashMap<>(network.get(device.did()));
                row.put("deviceId", device.did()); row.put("model", device.model()); row.put("online", device.online());
                row.put("homeId", home.id()); row.put("homeOwner", home.ownerId()); row.put("homeName", home.name());
                row.put("roomId", byDevice.containsKey(device.did()) ? byDevice.get(device.did()).id : "");
                row.put("roomName", byDevice.containsKey(device.did()) ? byDevice.get(device.did()).name : "");
                row.put("sourceWritable", account.equals(home.ownerId()));
                row.put("camera", device.isCamera()); outputDevices.add(row);
                if (outputDevices.size() > 20000) throw new Failure("invalid_device_response");
            }
        }
        return new LinkedHashMap<>(Map.of("homes", outputHomes, "devices", outputDevices, "failedHomes", failedHomes));
    }

    private static Property property(JsonNode input) {
        if (!input.isObject() || !input.path("siid").isIntegralNumber() || !input.path("piid").isIntegralNumber()
                || !input.path("siid").canConvertToInt() || !input.path("piid").canConvertToInt()) throw new Failure("invalid_request");
        int siid = input.path("siid").asInt(), piid = input.path("piid").asInt();
        if (siid <= 0 || piid <= 0) throw new Failure("invalid_request");
        return new Property(siid, piid);
    }

    static List<Map<String, Object>> properties(CloudMetadata.Gateway gateway, String did, JsonNode input, boolean write) {
        if (input == null || !input.isArray() || input.isEmpty() || input.size() > 64) throw new Failure("invalid_request");
        Map<Property, Map<String, Object>> parameters = new LinkedHashMap<>();
        for (JsonNode entry : input) {
            Property property = property(entry);
            Map<String, Object> item = new LinkedHashMap<>(Map.of("did", did, "siid", property.siid(), "piid", property.piid()));
            if (write) {
                JsonNode value = entry.get("value");
                if (value == null || !(value.isBoolean() || value.isNumber() || value.isTextual() && value.asText().length() <= 256)) {
                    throw new Failure("invalid_request");
                }
                item.put("value", value);
            }
            if (parameters.putIfAbsent(property, item) != null) throw new Failure("invalid_request");
        }
        if (!write) return propertyCall(gateway, did, parameters, false);
        List<Map<String, Object>> written = propertyCall(gateway, did, parameters, true);
        Map<Property, Map<String, Object>> toRead = new LinkedHashMap<>();
        for (Map<String, Object> item : written) {
            Property key = new Property((Integer) item.get("siid"), (Integer) item.get("piid"));
            if ((Integer) item.get("code") == 0) toRead.put(key, Map.of("did", did, "siid", key.siid, "piid", key.piid));
        }
        if (toRead.isEmpty()) return written;
        List<Map<String, Object>> verified = propertyCall(gateway, did, toRead, false);
        int index = 0;
        List<Map<String, Object>> output = new ArrayList<>();
        for (Map<String, Object> item : written) output.add((Integer) item.get("code") == 0 ? verified.get(index++) : item);
        return output;
    }

    private static List<Map<String, Object>> propertyCall(CloudMetadata.Gateway gateway, String did,
            Map<Property, Map<String, Object>> parameters, boolean write) {
        JsonNode reply = gateway.call(write ? "/miotspec/prop/set" : "/miotspec/prop/get", write
            ? Map.of("params", parameters.values()) : Map.of("datasource", 1, "params", parameters.values()));
        if (reply == null || !reply.isObject()) throw new Failure("property_response_invalid");
        if (reply.path("code").asInt(-1) == 3 || Set.of("SERVICETOKEN_EXPIRED", "serviceToken expired").contains(reply.path("message").asText()))
            throw new Failure("session_expired");
        if (!reply.path("code").isIntegralNumber() || reply.path("code").asInt(-1) != 0 || !reply.path("result").isArray())
            throw new Failure("property_response_invalid");
        Map<Property, Map<String, Object>> received = new LinkedHashMap<>();
        for (JsonNode row : reply.path("result")) {
            Property property = property(row);
            if (!did.equals(key(row.get("did"))) || !parameters.containsKey(property) || !row.path("code").isIntegralNumber() || !row.path("code").canConvertToInt())
                throw new Failure("property_response_invalid");
            int code = row.path("code").asInt();
            Map<String, Object> item = new LinkedHashMap<>(Map.of("siid", property.siid, "piid", property.piid, "code", code));
            JsonNode value = row.get("value");
            if (!write && code == 0) {
                if (value == null || !(value.isNumber() || value.isBoolean() || value.isTextual())) throw new Failure("property_response_invalid");
                item.put("value", value);
            }
            if (received.putIfAbsent(property, item) != null) throw new Failure("property_response_invalid");
        }
        List<Map<String, Object>> output = new ArrayList<>();
        for (Property property : parameters.keySet()) {
            if (!received.containsKey(property)) throw new Failure("property_response_invalid");
            output.add(received.get(property));
        }
        return output;
    }
}
