package alu.aiplayer.brain;

/**
 * A request about the squad that is not carried out, with the protocol's error code for why: {@code denied},
 * {@code not_found} or {@code busy}. (A malformed request is an {@link IllegalArgumentException}, which the bridge
 * answers as {@code bad_request}.)
 */
public final class Refused extends RuntimeException {

    private static final long serialVersionUID = 1L;

    public final String code;

    public Refused(String code, String message) {
        super(message);
        this.code = code;
    }
}
