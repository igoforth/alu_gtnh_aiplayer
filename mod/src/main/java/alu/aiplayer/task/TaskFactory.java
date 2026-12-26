package alu.aiplayer.task;

import com.google.gson.JsonObject;

import alu.aiplayer.bridge.RpcException;

/** Builds tasks from their protocol description. Constructors validate params and throw on bad input. */
public final class TaskFactory {

    private TaskFactory() {}

    public static Task create(String type, JsonObject params) {
        if (params == null) params = new JsonObject();
        return switch (type) {
            case "wait" -> new WaitTask(params);
            case "goto" -> new GotoTask(params);
            case "goto_player" -> new GotoPlayerTask(params);
            case "follow" -> new FollowTask(params);
            case "home" -> new HomeTask(params);
            case "dig" -> new DigTask(params);
            case "place" -> new PlaceTask(params);
            case "clear" -> new ClearTask(params);
            case "fill" -> new FillTask(params);
            case "flatten" -> new FlattenTask(params);
            case "deposit" -> new DepositTask(params);
            case "withdraw" -> new WithdrawTask(params);
            case "haul" -> new HaulTask(params);
            case "collect" -> new CollectTask(params);
            case "give" -> new GiveTask(params);
            case "blueprint" -> new BlueprintTask(params);
            case "craft" -> new CraftTask(params);
            case "process" -> new ProcessTask(params);
            case "use" -> params.has("entity") ? new EntityUseTask(params) : new UseTask(params);
            case "hold" -> new HoldTask(params);
            case "attack" -> new AttackTask(params);
            case "order", "cancel_order" -> new OrderTask(type, params);
            default -> throw RpcException.badRequest("unknown task type: " + type);
        };
    }
}
