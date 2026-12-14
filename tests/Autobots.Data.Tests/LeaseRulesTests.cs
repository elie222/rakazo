using Autobots.Data.Entities;
using Autobots.Data.Persistence;

namespace Autobots.Data.Tests;

public sealed class LeaseRulesTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 14, 12, 0, 0, TimeSpan.Zero);
    private static readonly TimeSpan Ttl = TimeSpan.FromSeconds(30);

    private static Lease Fresh() => new() { Key = "run:1", Fence = 0, ExpiresAt = DateTimeOffset.UnixEpoch };

    [Fact]
    public void A_free_lease_can_be_taken_and_the_fence_grows()
    {
        var lease = Fresh();

        LeaseRules.Take(lease, 1, Now, Ttl);

        Assert.Equal(1, lease.Fence);
        Assert.Equal(Now + Ttl, lease.ExpiresAt);
    }

    [Fact]
    public void A_held_lease_cannot_be_taken()
    {
        var lease = Fresh();
        LeaseRules.Take(lease, 1, Now, Ttl);

        Assert.False(LeaseRules.CanTake(lease, Now + TimeSpan.FromSeconds(10)));
        Assert.Throws<InvalidOperationException>(() => LeaseRules.Take(lease, 2, Now + TimeSpan.FromSeconds(10), Ttl));
    }

    [Fact]
    public void An_expired_lease_can_be_taken_with_a_higher_fence()
    {
        var lease = Fresh();
        LeaseRules.Take(lease, 1, Now, Ttl);
        var later = Now + Ttl;

        LeaseRules.Take(lease, 2, later, Ttl);

        Assert.Equal(2, lease.Fence);
    }

    [Fact]
    public void A_fence_that_does_not_grow_is_refused()
    {
        var lease = Fresh();
        LeaseRules.Take(lease, 5, Now, Ttl);

        Assert.Throws<InvalidOperationException>(() => LeaseRules.Take(lease, 5, Now + Ttl, Ttl));
    }

    [Fact]
    public void The_old_holder_loses_the_lease_when_a_new_holder_takes_it()
    {
        var lease = Fresh();
        LeaseRules.Take(lease, 1, Now, Ttl);
        var later = Now + Ttl;
        LeaseRules.Take(lease, 2, later, Ttl);

        Assert.False(LeaseRules.IsHeld(lease, 1, later));
        Assert.False(LeaseRules.Renew(lease, 1, later, Ttl));
        Assert.True(LeaseRules.IsHeld(lease, 2, later));
    }

    [Fact]
    public void Renew_extends_the_lease_only_before_it_runs_out()
    {
        var lease = Fresh();
        LeaseRules.Take(lease, 1, Now, Ttl);
        var renewAt = Now + TimeSpan.FromSeconds(20);

        Assert.True(LeaseRules.Renew(lease, 1, renewAt, Ttl));
        Assert.Equal(renewAt + Ttl, lease.ExpiresAt);
        Assert.False(LeaseRules.Renew(lease, 1, renewAt + Ttl, Ttl));
    }

    [Fact]
    public void Release_lets_the_next_holder_start_at_once()
    {
        var lease = Fresh();
        LeaseRules.Take(lease, 1, Now, Ttl);
        var releasedAt = Now + TimeSpan.FromSeconds(5);

        Assert.True(LeaseRules.Release(lease, 1, releasedAt));

        Assert.True(LeaseRules.CanTake(lease, releasedAt));
    }

    [Fact]
    public void Only_the_holder_can_release()
    {
        var lease = Fresh();
        LeaseRules.Take(lease, 2, Now, Ttl);

        Assert.False(LeaseRules.Release(lease, 1, Now));
        Assert.False(LeaseRules.CanTake(lease, Now));
    }
}
