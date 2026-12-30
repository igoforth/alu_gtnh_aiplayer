package alu.aiplayer.bot;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import org.junit.jupiter.api.Test;

import alu.aiplayer.task.AttackTask;
import alu.aiplayer.task.CollectTask;
import alu.aiplayer.task.DigTask;
import alu.aiplayer.task.GotoTask;
import alu.aiplayer.task.HomeTask;
import alu.aiplayer.task.TaskFactory;

class ReflexIgnoreThreatsTest {

    @Test
    void defaultsToFalseAndHonorsTrueOnMovementAndRecoveryTasks() {
        JsonObject plainGoto = new JsonObject();
        plainGoto.addProperty("x", 10);
        plainGoto.addProperty("z", 20);
        assertFalse(Reflex.ignoresAutomaticThreats(null));
        assertFalse(Reflex.ignoresAutomaticThreats(new GotoTask(plainGoto)));

        JsonObject braveGoto = new JsonObject();
        braveGoto.addProperty("x", 10);
        braveGoto.addProperty("z", 20);
        braveGoto.addProperty("ignoreThreats", true);
        assertTrue(Reflex.ignoresAutomaticThreats(new GotoTask(braveGoto)));

        JsonObject block = new JsonObject();
        block.addProperty("x", 1);
        block.addProperty("y", 64);
        block.addProperty("z", 2);
        JsonArray blocks = new JsonArray();
        blocks.add(block);
        JsonObject braveDig = new JsonObject();
        braveDig.add("blocks", blocks);
        braveDig.addProperty("ignoreThreats", true);
        assertTrue(Reflex.ignoresAutomaticThreats(new DigTask(braveDig)));

        JsonObject braveCollect = new JsonObject();
        braveCollect.addProperty("x", 1);
        braveCollect.addProperty("y", 64);
        braveCollect.addProperty("z", 2);
        braveCollect.addProperty("ignoreThreats", true);
        assertTrue(Reflex.ignoresAutomaticThreats(new CollectTask(braveCollect)));
        assertTrue(Reflex.ignoresAutomaticThreats(TaskFactory.create("dig", braveDig)));
    }

    @Test
    void reflexOrderTasksStayManagedByReflexOrders() {
        JsonObject home = new JsonObject();
        home.addProperty("name", "base");
        home.addProperty("ignoreThreats", true);
        assertFalse(Reflex.ignoresAutomaticThreats(new HomeTask(home)));

        JsonObject target = new JsonObject();
        target.addProperty("uuid", "00000000-0000-0000-0000-000000000001");
        target.addProperty("dim", 0);
        JsonArray entities = new JsonArray();
        entities.add(target);
        JsonObject attack = new JsonObject();
        attack.add("entities", entities);
        attack.addProperty("ignoreThreats", true);
        assertFalse(Reflex.ignoresAutomaticThreats(new AttackTask(attack)));
    }
}
