package mijia.bridge;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import micam.cloud.Device;
import micam.cloud.Home;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

public final class MijiaCloudProbe {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static JsonNode parse(String text) {
        try { return JSON.readTree(text); } catch (Exception e) { throw new AssertionError(e); }
    }
    public static void main(String[] args) {
        List<String> visited = new ArrayList<>();
        var inventory = MijiaCloud.discover((path, body) -> {
            Map<?, ?> payload = (Map<?, ?>) body;
            visited.add(path);
            return switch (path) {
                case "/v2/homeroom/gethome" -> parse("""
                    {"code":0,"result":{"homelist":[{"id":9007199254740993123,"name":"Roomy","roomlist":[{"id":10,"name":"Room","dids":["9007199254740993124"]}]}],
                    "share_home_list":[{"id":"23","uid":"99","name":"Other","roomlist":[]}],"has_more":true,"max_id":"100"}}
                    """);
                case "/v2/homeroom/get_dev_room_page" -> {
                    if (!payload.get("start_id").equals("100")) throw new AssertionError(payload);
                    yield parse("""
                        {"code":0,"result":{"info":[{"id":"9007199254740993123","roomlist":[{"id":10,"dids":["9007199254740993125"]}]}],"has_more":false}}
                        """);
                }
                case "/v2/home/home_device_list" -> {
                    if (payload.get("home_id").toString().equals("23")) {
                        if (!payload.get("home_owner").toString().equals("99")) throw new AssertionError(payload);
                        yield parse("{\"code\":0,\"result\":{\"device_info\":[]}}");
                    }
                    if (!payload.get("home_id").toString().equals("9007199254740993123") || !payload.get("home_owner").toString().equals("12")) throw new AssertionError(payload);
                    yield payload.get("start_did").equals("") ? parse("""
                        {"code":0,"result":{"device_info":[{"did":"9007199254740993124","name":"Fan","model":"dmaker.fan.p33","isOnline":false,"localip":"192.0.2.1","token":"secret"}],"has_more":true,"max_did":"9007199254740993124"}}
                        """) : parse("""
                        {"code":0,"result":{"device_info":[{"did":"9007199254740993125","name":"Lamp","model":"yeelink.light.lamp1","isOnline":true,"mac":"00:11:22:33:44:55"}],"has_more":false}}
                        """);
                }
                default -> throw new AssertionError(path);
            };
        }, "12");
        JsonNode result = JSON.valueToTree(inventory);
        if (visited.size() != 5 || result.path("homes").size() != 2 || result.path("devices").size() != 2) throw new AssertionError(result);
        if (!result.path("devices").get(0).path("deviceId").asText().equals("9007199254740993124") || result.toString().contains("secret")) throw new AssertionError(result);
        if (!result.path("devices").get(1).path("roomId").asText().equals("10") || !result.path("devices").get(1).path("mac").asText().equals("00:11:22:33:44:55")) throw new AssertionError(result);
        if (result.path("homes").get(1).path("sourceWritable").asBoolean()) throw new AssertionError(result);

        visited.clear();
        var requested = parse("[{\"siid\":2,\"piid\":1,\"value\":true},{\"siid\":2,\"piid\":2,\"value\":50}]");
        var results = MijiaCloud.properties((path, body) -> {
            visited.add(path);
            JsonNode payload = JSON.valueToTree(body);
            if (path.equals("/miotspec/prop/set")) {
                if (!payload.path("params").get(0).path("did").asText().equals("9007199254740993124")) throw new AssertionError(payload);
                return parse("""
                    {"code":0,"result":[{"did":"9007199254740993124","siid":2,"piid":2,"code":-1},{"did":"9007199254740993124","siid":2,"piid":1,"code":0}]}
                    """);
            }
            if (!path.equals("/miotspec/prop/get") || payload.path("params").size() != 1 || payload.path("datasource").asInt() != 1) throw new AssertionError(payload);
            return parse("{\"code\":0,\"result\":[{\"did\":\"9007199254740993124\",\"siid\":2,\"piid\":1,\"code\":0,\"value\":true}]}");
        }, "9007199254740993124", requested, true);
        JsonNode verified = JSON.valueToTree(results);
        if (visited.size() != 2 || !verified.get(0).path("value").asBoolean() || verified.get(1).path("code").asInt() != -1) throw new AssertionError(verified);

        // The original guarded metadata route can rename or move an actual
        // non-camera model without changing the legacy camera-only entry point.
        Home home = new Home("23", "12", "Home", false);
        String did = "9007199254740993124";
        String[] name = {"Fan"}, room = {"10"};
        CloudMetadata.Gateway gateway = (path, body) -> {
            if (path.equals("/v2/homeroom/gethome")) return JSON.valueToTree(Map.of("code", 0, "result", Map.of("homelist", List.of(
                Map.of("id", "23", "uid", "12", "name", "Home", "roomlist", List.of(
                    Map.of("id", "10", "name", "Room A", "dids", room[0].equals("10") ? List.of(did) : List.of()),
                    Map.of("id", "11", "name", "Room B", "dids", room[0].equals("11") ? List.of(did) : List.of())))))));
            Map<?, ?> payload = (Map<?, ?>) body;
            if (!payload.get("did").equals(did)) throw new AssertionError(payload);
            if (path.equals("/device/rename")) name[0] = (String) payload.get("newName");
            else if (path.equals("/homeroom/bind_device_to_room")) room[0] = (String) payload.get("id");
            else throw new AssertionError(path);
            return parse("{\"code\":0,\"result\":true}");
        };
        var lookup = (java.util.function.Supplier<List<Device>>) () -> List.of(new Device(did, name[0], "zhimi.fan.za5", null, true));
        try { CloudMetadata.readMetadata(gateway, "12", "cn", home, did, lookup); throw new AssertionError(); }
        catch (CloudMetadata.Failure failure) { if (!failure.reason.equals("camera_not_in_home")) throw failure; }
        var metadata = CloudMetadata.readMetadata(gateway, "12", "cn", home, did, lookup, false);
        var renamed = CloudMetadata.writeMetadata(gateway, "12", "cn", home, did, lookup, "rename", CloudMetadata.fingerprint(metadata), "New fan", () -> {}, false);
        var moved = CloudMetadata.writeMetadata(gateway, "12", "cn", home, did, lookup, "move", CloudMetadata.fingerprint(renamed), "11", () -> {}, false);
        if (!moved.get("name").equals("New fan") || !moved.get("roomId").equals("11")) throw new AssertionError(moved);
        try {
            CloudMetadata.writeMetadata(gateway, "99", "cn", home, did, lookup, "rename", CloudMetadata.fingerprint(moved), "Rejected", () -> {}, false);
            throw new AssertionError();
        } catch (CloudMetadata.Failure failure) { if (!failure.reason.equals("metadata_not_owner")) throw failure; }
    }
}
