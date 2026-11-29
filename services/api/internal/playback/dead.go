package playback

import (
	"context"
	"strings"
	"time"

	"martytv/api/internal/integrations/torrserver"
)

// Dead torrents: a release whose torrent gave this server nothing (no
// metadata at all, or not one connected peer and no byte while a viewer
// waited) is recorded in release_health, and the release list ranks it lower
// for a while (releases.deadPenalty). Any peer or byte later clears it.

// deadMinAge: a viewer who gave up on a source this old with nothing
// downloaded really waited (the TV switches by itself after 30 s); backing
// out after a few seconds says nothing about the torrent.
const deadMinAge = 25 * time.Second

// aliveEvery: how often a torrent that delivers is (re)confirmed alive.
const aliveEvery = 10 * time.Minute

// torrentGaveNothing: TorrServer works on the torrent, yet no peer is
// connected and no byte has arrived.
func torrentGaveNothing(t *torrserver.Torrent) bool {
	if t == nil {
		return false
	}
	switch t.Stat {
	case torrserver.StatAdded, torrserver.StatGettingInfo, torrserver.StatPreload, torrserver.StatWorking:
	default:
		return false // closed / only in the DB: its numbers say nothing
	}
	return t.ActivePeers == 0 && t.ConnectedSeeders == 0 && t.LoadedSize == 0 && t.PreloadedBytes == 0 && t.DownloadSpeed <= 0
}

// torrentDelivers: a connected peer or bytes in TorrServer's cache.
func torrentDelivers(t *torrserver.Torrent) bool {
	return t != nil && (t.ActivePeers > 0 || t.ConnectedSeeders > 0 || t.LoadedSize > 0 || t.PreloadedBytes > 0)
}

// markDead records that hash's torrent gave nothing (once per incident).
func (s *Service) markDead(ctx context.Context, hash, why string) {
	hash = strings.ToLower(hash)
	if !torrserver.ValidHash(hash) {
		return
	}
	s.mu.Lock()
	delete(s.alive, hash)
	s.mu.Unlock()
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO release_health (info_hash, dead_at) VALUES ($1, now())
		ON CONFLICT (info_hash) DO UPDATE SET dead_at = now(), dead_count = release_health.dead_count + 1`, hash); err != nil {
		s.log.Warn("release health: mark dead", "hash", hash, "err", err)
		return
	}
	s.log.Info("release health: torrent gave nothing", "hash", hash, "why", why)
}

// noteAlive clears hash's dead record (throttled: the TV polls every second or so).
func (s *Service) noteAlive(hash string) {
	hash = strings.ToLower(hash)
	now := time.Now()
	s.mu.Lock()
	if at, ok := s.alive[hash]; ok && now.Sub(at) < aliveEvery {
		s.mu.Unlock()
		return
	}
	for k, at := range s.alive {
		if now.Sub(at) >= aliveEvery {
			delete(s.alive, k)
		}
	}
	s.alive[hash] = now
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := s.pool.Exec(ctx, `DELETE FROM release_health WHERE info_hash = $1`, hash); err != nil {
		s.log.Warn("release health: clear", "hash", hash, "err", err)
	}
}
